# standard imports
import json
import math
import os
from queue import Queue
from datetime import datetime, timedelta, timezone
from threading import Thread
from urllib.parse import urlparse

# lib imports
from github import Auth, Github
from github.GithubException import GithubException
import requests
from tqdm import tqdm
import unhandled_exit

# local imports
from src import BASE_DIR
from src import helpers
from src import pr_metrics
from src import azure_signing
from src import catalog
from src.logger import log

COMMIT_ACTIVITY_READY = 'ready'
COMMIT_ACTIVITY_PENDING = 'pending'
COMMIT_ACTIVITY_FAILED = 'failed'
GITHUB_REPO_STEP_TIMEOUT = 90


def update_aur(aur_repos: list):
    """
    Cache and update data from aur API.
    """
    aur_base_url = 'https://aur.archlinux.org/rpc?v=5&type=info&arg='

    for repo in tqdm(
            iterable=aur_repos,
            desc='Updating AUR data',
    ):
        url = f'{aur_base_url}{repo}'
        response = helpers.s.get(url=url)
        data = response.json()

        file_path = os.path.join(BASE_DIR, 'aur', repo)
        helpers.write_json_files(file_path=file_path, data=data, base_dir=BASE_DIR)


def process_coverage_response(coverage_response, repo_name: str) -> tuple[list, bool]:
    """
    Process a coverage API response and determine if there's more data.
    """
    try:
        coverage_json = coverage_response.json()

        if coverage_response.status_code == 200 and 'results' in coverage_json:
            results = coverage_json['results']
            if results:
                has_more = coverage_json.get('next') is not None
                return results, has_more
    except Exception as e:
        log.warning(f'Error fetching coverage trend for {repo_name}: {e}')

    return [], False


def fetch_coverage_trend_for_repo(base_url: str, repo_name: str, headers: dict) -> list:
    """
    Fetch coverage trend data for a single repository.
    """
    coverage_trend_data = []
    page = 1
    has_more = True

    while has_more:
        coverage_url = f'{base_url}/repos/{repo_name}/coverage/'
        params = {
            'interval': '7d',
            'page': page,
            'page_size': 100,
        }

        coverage_response = helpers.s.get(url=coverage_url, headers=headers, params=params)
        results, has_more = process_coverage_response(coverage_response, repo_name)

        if results:
            coverage_trend_data.extend(results)
            page += 1

    return coverage_trend_data


def _codecov_repositories(base_url: str, headers: dict):
    """Paginate one org's public Codecov inventory without trusting cross-service next links."""
    url = f'{base_url}/repos?page_size=500'
    while url:
        response = helpers.s.get(url=url, headers=headers)
        try:
            data = response.json()
        except requests.exceptions.JSONDecodeError as error:
            raise requests.exceptions.HTTPError('Invalid Codecov repository response') from error
        if response.status_code != 200:
            raise requests.exceptions.HTTPError(f'Codecov repository request failed (HTTP {response.status_code})')
        yield from data['results']
        url = data.get('next')
        if url:
            normalized = url.replace('https://api.codecov.io/', 'https://codecov.io/')
            endpoint = urlparse(normalized)._replace(query='', fragment='').geturl().rstrip('/')
            if endpoint != f'{base_url}/repos':
                raise ValueError('Invalid Codecov pagination URL')


def _merge_coverage_history(path: str, incoming: list) -> list:
    """Keep historical source-org coverage when a destination Codecov project starts a new series."""
    previous = catalog.read_json(f'{path}.json', [])
    points = {entry['timestamp']: entry for entry in [*previous, *incoming] if entry.get('timestamp')}
    return sorted(points.values(), key=lambda entry: entry['timestamp'])


def _archived_codecov_repositories(owner: str, keys: dict | None) -> set:
    """Get archived names in the current org without blocking collection on a missing cache."""
    archived_repos = set()
    repos_path = os.path.join(BASE_DIR, 'github', 'repos.json')
    if os.path.exists(repos_path):
        try:
            with open(repos_path) as f:
                archived_repos = {r['name'] for r in json.load(f) if r.get('archived')
                                  and (keys is None or catalog.full_name(r).split('/')[0] == owner)}
        except Exception as e:
            log.warning(f'Could not load GitHub repos for archived check: {e}')
    return archived_repos


def _update_codecov_org(owner: str, keys: dict | None = None):
    """Refresh one organization, retaining legacy name-only cache identities where assigned."""
    archived_repos = _archived_codecov_repositories(owner, keys)

    headers = {
        'Accept': 'application/json',
        'Authorization': f'bearer {os.environ["CODECOV_TOKEN"]}',
    }
    base_url = f'https://codecov.io/api/v2/github/{owner}'
    fresh = True

    for repo in tqdm(
            iterable=_codecov_repositories(base_url, headers),
            desc=f'Updating Codecov data ({owner})',
    ):
        if (repo.get('active') is False or repo['name'] in archived_repos
                or (keys is not None and repo['name'] not in keys)):
            continue
        key = catalog.cache_key(keys[repo['name']]) if keys is not None else repo['name']

        # Get repo details
        url = f'{base_url}/repos/{repo["name"]}'
        response = helpers.s.get(url=url, headers=headers)
        data = response.json()
        if response.status_code != 200:
            log.warning(f'Codecov data unavailable for {owner}/{repo["name"]}; retaining cached data.')
            fresh = False
            continue

        file_path = os.path.join(BASE_DIR, 'codecov', key)
        helpers.write_json_files(file_path=file_path, data=data, base_dir=BASE_DIR)

        # Get coverage trend data
        coverage_trend_data = fetch_coverage_trend_for_repo(base_url, repo["name"], headers)

        # Save coverage trend data
        if coverage_trend_data:
            coverage_trend_path = os.path.join(BASE_DIR, 'codecov', f'{key}_coverage_trend')
            helpers.write_json_files(file_path=coverage_trend_path,
                                     data=_merge_coverage_history(coverage_trend_path, coverage_trend_data),
                                     base_dir=BASE_DIR)
    return fresh


def update_codecov():
    """Collect coverage separately for each discovered org, preserving failed-org caches."""
    state = catalog.read_json(os.path.join(BASE_DIR, 'github', 'catalog.json'), None)
    if state is None:
        return _update_codecov_org(os.environ['GITHUB_REPOSITORY_OWNER'])
    records = catalog.read_json(os.path.join(BASE_DIR, 'github', 'repos.json'), [])
    for org in state['organizations']:
        keys = {repo['name']: repo for repo in records
                if catalog.full_name(repo).split('/')[0].lower() == org['name'].lower() and not repo.get('private')}
        try:
            fresh = _update_codecov_org(org['name'], keys)
            org['codecov_status'] = 'ok' if fresh else 'stale'
        except Exception:
            org['codecov_status'] = 'stale'
            log.warning(f'Codecov organization {org["name"]} unavailable; retaining its cached data.')
    helpers.write_json_files(os.path.join(BASE_DIR, 'github', 'catalog'), state, base_dir=BASE_DIR)


def update_discord():
    """
    Cache and update data from Discord API.
    """
    discord_urls = [
        f'https://discordapp.com/api/invites/{os.environ["DISCORD_INVITE"]}?with_counts=true',
    ]

    for discord_url in tqdm(
            iterable=discord_urls,
            desc='Updating Discord data',
    ):
        response = helpers.s.get(url=discord_url)
        data = response.json()

        file_path = os.path.join(BASE_DIR, 'discord', 'invite')
        helpers.write_json_files(file_path=file_path, data=data, base_dir=BASE_DIR)


def update_fb():
    """
    Get the number of Facebook page likes and group members.
    """
    fb_base_url = 'https://graph.facebook.com/'

    fb_endpoints = {}

    if os.getenv('FACEBOOK_GROUP_ID'):
        fb_endpoints['group'] = (f'{os.environ["FACEBOOK_GROUP_ID"]}?'
                                 f'fields=member_count,name,description&access_token={os.environ["FACEBOOK_TOKEN"]}')
    if os.getenv('FACEBOOK_PAGE_ID'):
        fb_endpoints['page'] = (f'{os.environ["FACEBOOK_PAGE_ID"]}/'
                                f'insights?metric=page_fans&access_token={os.environ["FACEBOOK_TOKEN"]}')

    for key, value in tqdm(
            iterable=fb_endpoints.items(),
            desc='Updating Facebook data',
    ):
        url = f'{fb_base_url}/{value}'
        response = helpers.s.get(url=url)

        data = response.json()
        try:
            data['paging']
        except KeyError:
            pass
        else:
            # remove facebook token from data
            del data['paging']

        file_path = os.path.join(BASE_DIR, 'facebook', key)
        helpers.write_json_files(file_path=file_path, data=data, base_dir=BASE_DIR)


def _commit_participation_url(repo) -> str:
    """
    Build the GitHub REST URL for a repository's weekly commit participation.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    str
        GitHub REST API URL.
    """
    return f'https://api.github.com/repos/{repo.owner.login}/{repo.name}/stats/participation'


def _commit_activity_cache_path(repo) -> str:
    """
    Return the cache path for a repository's weekly commit activity.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    str
        File path without the ``.json`` extension.
    """
    return os.path.join(BASE_DIR, 'github', 'commitActivity', catalog.cache_key(repo))


def _commit_activity_hash_cache_path(repo) -> str:
    """
    Return the cache path for a repository's commit-activity source SHA.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    str
        File path without the ``.json`` extension.
    """
    return os.path.join(BASE_DIR, 'github', 'commitActivityHashes', catalog.cache_key(repo))


def _has_cached_commit_activity(repo) -> bool:
    """
    Return whether cached weekly commit activity exists for a repository.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    bool
        True when a valid cached stats file exists.
    """
    try:
        with open(f'{_commit_activity_cache_path(repo)}.json') as f:
            return isinstance(json.load(f), list)
    except Exception:
        return False


def _cached_commit_activity_sha(repo) -> str | None:
    """
    Return the cached default-branch SHA for a repository's commit activity.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    str or None
        Cached SHA when available.
    """
    try:
        with open(f'{_commit_activity_hash_cache_path(repo)}.json') as f:
            data = json.load(f)
    except Exception:
        return None

    sha = data.get('sha') if isinstance(data, dict) else None
    return sha if isinstance(sha, str) else None


def _default_branch_sha(repo) -> str:
    """
    Return the current default-branch commit SHA for a repository.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    str
        Default-branch commit SHA.
    """
    return repo.get_branch(repo.default_branch).commit.sha


def _write_commit_activity(repo, commit_activity: list, sha: str | None = None) -> None:
    """
    Write weekly commit activity for a repository.

    Parameters
    ----------
    repo :
        PyGithub Repository object.
    commit_activity : list
        Weekly commit activity records from GitHub's REST API.
    sha : str or None
        Default-branch commit SHA that produced the stats.
    """
    helpers.write_json_files(file_path=_commit_activity_cache_path(repo), data=commit_activity, base_dir=BASE_DIR)
    if sha:
        helpers.write_json_files(
            file_path=_commit_activity_hash_cache_path(repo), data={'sha': sha}, base_dir=BASE_DIR,
        )


def _run_github_repo_step(repo, step: str, func: callable, default=None, timeout: int = GITHUB_REPO_STEP_TIMEOUT):
    """
    Run an optional per-repository GitHub step with a total timeout.

    Parameters
    ----------
    repo :
        PyGithub Repository object.
    step : str
        Human-readable step name for logs.
    func : callable
        Function to run.
    default :
        Value returned when the step errors or times out.
    timeout : int
        Maximum seconds to wait for the step.

    Returns
    -------
    any
        The callable result, or ``default`` when the step fails.
    """
    result_queue = Queue(maxsize=1)

    def runner():
        try:
            result_queue.put((True, func()))
        except Exception as e:
            result_queue.put((False, e))

    thread = Thread(target=runner, daemon=True)
    thread.start()
    thread.join(timeout=timeout)

    if thread.is_alive():
        log.warning(f'Timeout after {timeout}s while running GitHub {step} for {repo.name}, skipping.')
        return default

    success, value = result_queue.get()
    if success:
        return value

    log.warning(f'Error running GitHub {step} for {repo.name}: {value}')
    return default


def _participation_to_commit_activity(participation: dict) -> list[dict]:
    """
    Convert GitHub participation stats into commit-activity-shaped records.

    Parameters
    ----------
    participation : dict
        Response body from ``/stats/participation``.

    Returns
    -------
    list
        Weekly commit activity records with ``week`` and ``total`` keys.
    """
    totals = participation.get('all', [])
    if not isinstance(totals, list):
        return []

    today = datetime.now(tz=timezone.utc).date()
    days_since_sunday = (today.weekday() + 1) % 7
    newest_week = today - timedelta(days=days_since_sunday)

    return [
        {
            'days': [0, 0, 0, 0, 0, 0, 0],
            'total': total,
            'week': int(
                datetime.combine(
                    newest_week - timedelta(weeks=len(totals) - index - 1),
                    datetime.min.time(),
                    tzinfo=timezone.utc,
                ).timestamp()
            ),
        }
        for index, total in enumerate(totals)
        if isinstance(total, int)
    ]


def _fetch_commit_activity(repo, headers: dict, sha: str | None = None) -> str:
    """
    Fetch weekly total commit counts for a repository.

    GitHub's ``/stats/commit_activity`` endpoint can return ``202`` for a long
    time in CI. The dashboard only charts weekly totals, so use
    ``/stats/participation`` and keep writing the existing ``commitActivity``
    cache files for builder compatibility.

    Parameters
    ----------
    repo :
        PyGithub Repository object.
    headers : dict
        HTTP headers including the GitHub authorisation token.
    sha : str or None
        Default-branch commit SHA that produced the stats.

    Returns
    -------
    str
        One of ``COMMIT_ACTIVITY_READY``, ``COMMIT_ACTIVITY_PENDING``, or
        ``COMMIT_ACTIVITY_FAILED``.
    """
    # Use participation instead of commit_activity because the dashboard only
    # needs weekly totals, and commit_activity can remain at 202 in CI.
    url = _commit_participation_url(repo)
    try:
        response = helpers.s.get(url=url, headers=headers)
    except requests.exceptions.RequestException as e:
        log.warning(f'Error fetching commit activity for {repo.name}: {e}')
        return COMMIT_ACTIVITY_FAILED

    if response.status_code == 202:
        return COMMIT_ACTIVITY_PENDING

    try:
        data = response.json()
    except Exception as e:
        log.warning(f'Error parsing commit activity for {repo.name}: {e}')
        return COMMIT_ACTIVITY_FAILED

    if response.status_code != 200:
        message = data.get('message', response.text) if isinstance(data, dict) else response.text
        log.warning(f'Error fetching commit activity for {repo.name}: {message}')
        return COMMIT_ACTIVITY_FAILED

    commit_activity = _participation_to_commit_activity(data)
    if not commit_activity:
        log.warning(f'Unexpected commit activity response for {repo.name}: {data}')
        return COMMIT_ACTIVITY_FAILED

    _write_commit_activity(repo, commit_activity, sha)
    return COMMIT_ACTIVITY_READY


def _seed_star_history(repo, total: int, initial_samples: int) -> list[dict]:
    """
    Fetch evenly-spaced pages from the stargazers API for a first-time seed.

    Parameters
    ----------
    repo :
        PyGithub Repository object.
    total : int
        Current star count (used to calculate page spread).
    initial_samples : int
        Maximum number of pages to request.

    Returns
    -------
    list
        Unsorted list of ``{date, stars}`` dicts sampled across the history.
    """
    per_page = 100
    total_pages = math.ceil(total / per_page)

    if total_pages <= initial_samples:
        pages_to_fetch = list(range(total_pages))
    else:
        pages_to_fetch = sorted({
            round(i * (total_pages - 1) / (initial_samples - 1))
            for i in range(initial_samples)
        })

    history = []
    stargazers = repo.get_stargazers_with_dates()
    for page_idx in pages_to_fetch:
        try:
            page = stargazers.get_page(page_idx)
            if not page:
                continue
            history.append({
                'date': page[0].starred_at.strftime('%Y-%m-%d'),
                'stars': page_idx * per_page + 1,
            })
            if len(page) > 1:
                history.append({
                    'date': page[-1].starred_at.strftime('%Y-%m-%d'),
                    'stars': page_idx * per_page + len(page),
                })
        except Exception as e:
            log.warning(f'Error fetching star history page {page_idx} for {repo.name}: {e}')

    return history


def _collect_star_history(repo, initial_samples: int = 5) -> list:
    """
    Build a cumulative star-history time series for a repository.

    On the first call for a repo the function seeds the history by fetching a
    small number of evenly-spaced API pages (``initial_samples``).  On every
    subsequent call it reads the cached file and appends only today's current
    star count, so **no additional API requests are made after the initial
    seed**.

    Parameters
    ----------
    repo :
        PyGithub Repository object.
    initial_samples : int
        Number of pages to fetch when no cached history exists yet.

    Returns
    -------
    list
        List of dicts with keys ``date`` (YYYY-MM-DD) and ``stars``
        (cumulative star count at that point in time).
    """
    total = repo.stargazers_count
    if total == 0:
        return []

    today = datetime.now(tz=timezone.utc).strftime('%Y-%m-%d')
    cache_path = os.path.join(BASE_DIR, 'github', 'starHistory', f'{catalog.cache_key(repo)}.json')

    existing = []
    if os.path.exists(cache_path):
        try:
            with open(cache_path) as f:
                existing = json.load(f)
        except Exception:
            pass

    if existing:
        if existing[-1]['date'] == today:
            existing[-1]['stars'] = total
        else:
            existing.append({'date': today, 'stars': total})
        return existing

    history: list[dict] = list(_seed_star_history(repo, total, initial_samples))
    if not history or history[-1]['date'] != today:
        history.append({'date': today, 'stars': total})
    return history


def _fetch_code_scanning_alerts(repo) -> list | None:
    """
    Fetch all code scanning alerts for a repository.

    Parameters
    ----------
    repo
        PyGithub Repository object.

    Returns
    -------
    list | None
        Alert objects, or None when analysis is unavailable; retain existing caches in that case.
    """
    try:
        alerts = list(repo.get_codescan_alerts())
        return alerts
    except GithubException as e:
        if e.status == 404:
            log.warning(f'No code scanning analysis for {repo.name}, skipping code scanning alerts.')
            return None
        raise


def _alert_dates(alert) -> set:
    """
    Return the set of YYYY-MM-DD strings that are significant for an alert.

    Parameters
    ----------
    alert :
        Code scanning alert object.

    Returns
    -------
    set
        Dates on which the alert was created, dismissed, or fixed.
    """
    dates = set()
    for attr in ('created_at', 'dismissed_at', 'fixed_at'):
        dt = getattr(alert, attr, None)
        if dt:
            dates.add(dt.strftime('%Y-%m-%d'))
    return dates


def _alert_open_on(alert, date: str) -> bool:
    """
    Return whether an alert was open at the end of a given date.

    Parameters
    ----------
    alert :
        Code scanning alert object.
    date : str
        Date string in YYYY-MM-DD format.

    Returns
    -------
    bool
        True when the alert was created on or before ``date`` and had not yet
        been dismissed or fixed by the end of ``date``.
    """
    created = getattr(alert, 'created_at', None)
    if not created or created.strftime('%Y-%m-%d') > date:
        return False
    dismissed = getattr(alert, 'dismissed_at', None)
    if dismissed and dismissed.strftime('%Y-%m-%d') <= date:
        return False
    fixed = getattr(alert, 'fixed_at', None)
    if fixed and fixed.strftime('%Y-%m-%d') <= date:
        return False
    return True


def _build_code_scanning_history(alerts: list) -> list[dict]:
    """
    Build a complete daily history of open code scanning alert counts.

    For each date on which any alert was created, dismissed, or fixed the open
    count is computed as the number of alerts that were created on or before
    that date and had not yet been dismissed or fixed by the end of that date.

    Parameters
    ----------
    alerts : list
        List of code scanning alert objects.  Each object must expose
        ``created_at`` (datetime) and optionally ``dismissed_at`` and
        ``fixed_at`` (datetime or None).

    Returns
    -------
    list
        Sorted list of ``{date, open}`` records.
    """
    dates = set()
    for alert in alerts:
        dates |= _alert_dates(alert)

    if not dates:
        return []

    return [
        {'date': date, 'open': sum(1 for a in alerts if _alert_open_on(a, date))}
        for date in sorted(dates)
    ]


def _collect_open_pulls(repo) -> list[dict]:
    """
    Fetch open pull request summary data for a repository.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    list
        Pull request summary dictionaries.
    """
    # Reuse the open snapshot so the main table and metrics agree even as PRs change during a build.
    cache = pr_metrics.load_cache(BASE_DIR, catalog.cache_key(repo))
    if pr_metrics.cache_is_fresh(cache, datetime.now(timezone.utc)):
        fields = ('number', 'title', 'author', 'labels', 'assignees', 'created_at', 'updated_at', 'draft', 'milestone')
        return [{key: pr[key] for key in fields} for pr in cache['pull_requests'] if pr['state'] == 'open']

    # Repositories outside metrics and failed GraphQL collections still use the REST summary.
    pulls_data = []
    for pr in repo.get_pulls(state='open'):
        pulls_data.append({
            'number': pr.number,
            'title': pr.title,
            'author': pr.user.login if pr.user else None,
            'labels': [label.name for label in pr.labels],
            'assignees': [assignee.login for assignee in pr.assignees],
            'created_at': pr.created_at.isoformat(),
            'updated_at': pr.updated_at.isoformat(),
            'draft': pr.draft,
            'milestone': pr.milestone.title if pr.milestone else None,
        })
    return pulls_data


def _collect_pr_metrics(repos: list, headers: dict) -> None:
    """Refresh cached pull-request metrics for active dashboard repositories."""
    for repo in tqdm(
            iterable=repos,
            desc='Collecting GitHub PR metrics',
    ):
        _run_github_repo_step(
            repo,
            'PR metrics',
            lambda current_repo=repo: pr_metrics.refresh_repository(
                current_repo,
                BASE_DIR,
                headers,
                helpers.s,
            ),
            # The initial backfill can span dozens of pages for larger repositories.
            timeout=360,
        )


def _is_pull_request_issue(issue) -> bool:
    """
    Return whether a GitHub issue object represents a pull request.
    """
    if getattr(issue, 'pull_request', None):
        return True

    raw_data = getattr(issue, 'raw_data', {}) or {}
    return 'pull_request' in raw_data and raw_data.get('pull_request') is not None


def _collect_open_issues(repo) -> list[dict]:
    """
    Fetch open issue summary data for a repository, excluding pull requests.

    Parameters
    ----------
    repo :
        PyGithub Repository object.

    Returns
    -------
    list
        Issue summary dictionaries.
    """
    issues_data = []
    for issue in repo.get_issues(state='open'):
        if _is_pull_request_issue(issue):
            continue

        author = getattr(issue, 'user', None)
        author_login = getattr(author, 'login', None)
        author_type = getattr(author, 'type', None)
        issues_data.append({
            'number': issue.number,
            'title': issue.title,
            'author': author_login,
            'author_type': author_type,
            'is_bot': helpers.is_bot_issue_author(author_login, author_type),
            'labels': [label.name for label in issue.labels],
            'assignees': [assignee.login for assignee in issue.assignees],
            'created_at': issue.created_at.isoformat(),
            'updated_at': issue.updated_at.isoformat(),
            'milestone': issue.milestone.title if issue.milestone else None,
        })
    return issues_data


def _fetch_open_graph_image_url(repo, headers: dict, graphql_url: str) -> str:
    """
    Fetch a repository's OpenGraph image URL from GitHub GraphQL.

    Parameters
    ----------
    repo :
        PyGithub Repository object.
    headers : dict
        HTTP headers including the GitHub authorisation token.
    graphql_url : str
        GitHub GraphQL endpoint URL.

    Returns
    -------
    str
        OpenGraph image URL.
    """
    query = """
    {
      repository(owner: "%s", name: "%s") {
        openGraphImageUrl
      }
    }
    """ % (repo.owner.login, repo.name)

    response = helpers.s.post(url=graphql_url, json={'query': query}, headers=headers)
    repo_data = response.json()
    try:
        return repo_data['data']['repository']['openGraphImageUrl']
    except KeyError:
        raise RuntimeError(f'Error: update_github: {repo_data}') from None


def _collect_commit_activity(repos: list, headers: dict) -> None:
    """
    Collect weekly commit totals for active repositories.

    GitHub caches repository stats by the current default-branch SHA. Reuse
    cached files while the SHA matches, and refresh only when the SHA changes
    or when no cached stats file exists. The first pass gives GitHub a chance
    to calculate participation stats for every changed repository; the second
    pass revisits only repositories that returned ``202`` during the first
    request.

    Parameters
    ----------
    repos : list
        Active PyGithub Repository objects.
    headers : dict
        HTTP headers including the GitHub authorisation token.
    """
    pending_repos = []

    for repo in tqdm(
            iterable=repos,
            desc='Priming GitHub commit activity',
    ):
        sha = _run_github_repo_step(repo, 'default branch SHA', lambda repo=repo: _default_branch_sha(repo))
        if sha and _has_cached_commit_activity(repo) and _cached_commit_activity_sha(repo) == sha:
            continue

        status = _fetch_commit_activity(repo, headers, sha)
        if status == COMMIT_ACTIVITY_PENDING:
            pending_repos.append((repo, sha))

    if not pending_repos:
        return

    still_pending = []
    for repo, sha in tqdm(
            iterable=pending_repos,
            desc='Collecting GitHub commit activity',
    ):
        status = _fetch_commit_activity(repo, headers, sha)
        if status == COMMIT_ACTIVITY_PENDING:
            still_pending.append(repo.name)

    if still_pending:
        repo_names = ', '.join(still_pending)
        log.warning(f'GitHub commit activity is still being calculated for: {repo_names}')


def _process_github_repo(repo, headers: dict, graphql_url: str) -> None:
    """
    Collect and cache all per-repository data for a single GitHub repo.

    Parameters
    ----------
    repo :
        PyGithub Repository object.
    headers : dict
        HTTP headers including the GitHub authorisation token.
    graphql_url : str
        GitHub GraphQL endpoint URL.
    """
    # languages
    languages = _run_github_repo_step(repo, 'languages', repo.get_languages)
    if languages is not None:
        file_path = os.path.join(BASE_DIR, 'github', 'languages', catalog.cache_key(repo))
        helpers.write_json_files(file_path=file_path, data=languages, base_dir=BASE_DIR)

    # open pull requests
    pulls_data = _run_github_repo_step(repo, 'pull requests', lambda: _collect_open_pulls(repo))
    if pulls_data is not None:
        file_path = os.path.join(BASE_DIR, 'github', 'pulls', catalog.cache_key(repo))
        helpers.write_json_files(file_path=file_path, data=pulls_data, base_dir=BASE_DIR)

    # open issues
    issues_data = _run_github_repo_step(repo, 'issues', lambda: _collect_open_issues(repo))
    if issues_data is not None:
        file_path = os.path.join(BASE_DIR, 'github', 'issues', catalog.cache_key(repo))
        helpers.write_json_files(file_path=file_path, data=issues_data, base_dir=BASE_DIR)

    # open code scanning alerts and per-day history
    alerts = _run_github_repo_step(repo, 'code scanning alerts', lambda: _fetch_code_scanning_alerts(repo))
    if alerts is not None:
        open_alert_count = sum(
            1 for a in alerts if getattr(a, 'state', None) == 'open'
        )
        file_path = os.path.join(BASE_DIR, 'github', 'codeScanning', catalog.cache_key(repo))
        helpers.write_json_files(file_path=file_path, base_dir=BASE_DIR, data={
            'repo': repo.name,
            'open': open_alert_count,
            'updated_at': datetime.now(tz=timezone.utc).isoformat(),
        })

        code_scanning_history = _build_code_scanning_history(alerts)
        file_path = os.path.join(BASE_DIR, 'github', 'codeScanningHistory', catalog.cache_key(repo))
        helpers.write_json_files(file_path=file_path, data=code_scanning_history, base_dir=BASE_DIR)

    # star history (sampled to cap API calls)
    star_history = _run_github_repo_step(repo, 'star history', lambda: _collect_star_history(repo))
    if star_history:
        file_path = os.path.join(BASE_DIR, 'github', 'starHistory', catalog.cache_key(repo))
        helpers.write_json_files(file_path=file_path, data=star_history, base_dir=BASE_DIR)

    # openGraphImages - uses GraphQL
    image_url = _run_github_repo_step(
        repo,
        'OpenGraph image URL',
        lambda: _fetch_open_graph_image_url(repo, headers, graphql_url),
    )
    if image_url and 'avatars' not in image_url:
        file_path = os.path.join(BASE_DIR, 'github', 'openGraphImages', catalog.cache_key(repo))
        _run_github_repo_step(
            repo,
            'OpenGraph image download',
            lambda: helpers.save_image_from_url(
                file_path=file_path,
                file_extension='png',
                image_url=image_url,
                size_x=624,
                size_y=312,
            ),
            timeout=30,
        )


def update_github():
    """
    Cache and update GitHub Repo banners and data.
    """
    g = Github(auth=Auth.Token(os.environ["GITHUB_TOKEN"]), timeout=30)
    g.per_page = 100

    repos, _ = catalog.discover(g, BASE_DIR)

    # GraphQL query still uses direct requests
    headers = {
        'Accept': 'application/vnd.github+json',
        'Authorization': f'token {os.environ["GITHUB_TOKEN"]}',
        'X-GitHub-Api-Version': '2022-11-28',
    }
    graphql_url = 'https://api.github.com/graphql'

    active_repos = [repo for repo in repos if not repo.archived]
    _collect_commit_activity(active_repos, headers)
    metric_repos = [repo for repo in active_repos if pr_metrics.is_active_repo(repo.raw_data)]
    _collect_pr_metrics(metric_repos, headers)

    # Lifetime contributions include public repositories that have since been archived.
    for repo in tqdm(iterable=repos, desc='Collecting merged PR authors'):
        _run_github_repo_step(
            repo,
            'merged PR authors',
            lambda current=repo: pr_metrics.refresh_authors(current, BASE_DIR, headers, helpers.s),
            timeout=180,
        )

    for repo in tqdm(
            iterable=active_repos,
            desc='Updating GitHub data',
    ):
        _process_github_repo(repo, headers, graphql_url)


def update_patreon():
    """
    Get patron count from Patreon.

    Patreon id can be obtained in browser developer console using the following javascript:
    `window.patreon.bootstrap.campaign.data.id`
    """
    patreon_urls = [
        F'https://www.patreon.com/api/campaigns/{os.environ["PATREON_CAMPAIGN_ID"]}',
    ]

    for patreon_url in tqdm(
            iterable=patreon_urls,
            desc='Updating Patreon data',
    ):
        response = helpers.cs.get(url=patreon_url)

        data = response.json()['data']['attributes']

        file_path = os.path.join(BASE_DIR, 'patreon', 'LizardByte')
        helpers.write_json_files(file_path=file_path, data=data, base_dir=BASE_DIR)


def readthedocs_loop(url: str, file_path: str) -> list:
    headers = {
        'Authorization': f'token {os.environ["READTHEDOCS_TOKEN"]}',
        'Accept': 'application/json'
    }

    results = []

    while True:
        response = helpers.rtd_s.get(url=url, headers=headers)
        try:
            data = response.json()
        except requests.exceptions.JSONDecodeError:
            break

        try:
            results.extend(data['results'])
        except KeyError:
            pass

        try:
            url = data['next']
        except KeyError:
            url = None

        if not url:
            break

    if results:
        helpers.write_json_files(file_path=file_path, data=results, base_dir=BASE_DIR)

    return results


def update_readthedocs():
    """
    Cache and update readthedocs info.
    """
    url_base = 'https://readthedocs.org'
    url = f'{url_base}/api/v3/projects/'

    file_path = os.path.join(BASE_DIR, 'readthedocs', 'projects')
    projects = readthedocs_loop(url=url, file_path=file_path)

    for project in tqdm(
            iterable=projects,
            desc='Updating Readthedocs data',
    ):
        git_url = project['repository']['url']
        repo_name = catalog.documentation_key(BASE_DIR, git_url)

        skip_links = [
            'builds',  # skip builds, too much data and too slow
            'environmentvariables',  # not needed
            'notifications',  # not needed
        ]
        for link in project['_links']:
            if link in skip_links:
                continue

            file_path = os.path.join(BASE_DIR, 'readthedocs', link, repo_name)

            url = project['_links'][link]
            readthedocs_loop(url=url, file_path=file_path)


def append_thread_if_env_set(
        env_vars: list,
        name: str,
        target: callable,
        threads: list,
        kwargs: dict = None,
):
    if all(os.getenv(var) for var in env_vars):
        threads.append(Thread(name=name, target=target, kwargs=kwargs))


def update():
    # Threads that are fully independent of each other and of GitHub data.
    independent_threads = []
    independent_threads.append(Thread(name='azure-signing', target=azure_signing.update, kwargs={'base_dir': BASE_DIR}))

    append_thread_if_env_set(
        env_vars=['DASHBOARD_AUR_REPOS'],
        name='aur',
        target=update_aur,
        threads=independent_threads,
        kwargs={'aur_repos': os.getenv('DASHBOARD_AUR_REPOS').split(',')},
    )
    append_thread_if_env_set(
        env_vars=['DISCORD_INVITE'],
        name='discord',
        target=update_discord,
        threads=independent_threads,
    )
    append_thread_if_env_set(
        env_vars=['FACEBOOK_TOKEN', 'FACEBOOK_PAGE_ID'],
        name='facebook',
        target=update_fb,
        threads=independent_threads,
    )
    append_thread_if_env_set(
        env_vars=['PATREON_CAMPAIGN_ID'],
        name='patreon',
        target=update_patreon,
        threads=independent_threads,
    )

    # Dependent collectors need current repository identities and archive flags.
    github_threads = []
    append_thread_if_env_set(
        env_vars=['GITHUB_TOKEN', 'GITHUB_REPOSITORY_OWNER'],
        name='github',
        target=update_github,
        threads=github_threads,
    )

    repository_threads = []
    append_thread_if_env_set(
        env_vars=['CODECOV_TOKEN', 'GITHUB_REPOSITORY_OWNER'],
        name='codecov',
        target=update_codecov,
        threads=repository_threads,
    )
    append_thread_if_env_set(
        env_vars=['READTHEDOCS_TOKEN'],
        name='readthedocs',
        target=update_readthedocs,
        threads=repository_threads,
    )

    # setup threading exception handling
    if os.getenv('THREADING_EXCEPTION_HANDLER'):
        unhandled_exit.activate()

    # Phase 1: start independent threads and GitHub in parallel.
    for thread in tqdm(iterable=independent_threads + github_threads, desc='Starting threads'):
        thread.start()

    # Wait for GitHub identities before starting Codecov and Read the Docs.
    for thread in tqdm(iterable=github_threads, desc='Waiting for GitHub thread'):
        thread.join()

    # Phase 2: collect services using the refreshed repository identities.
    for thread in tqdm(iterable=repository_threads, desc='Starting repository service threads'):
        thread.start()

    # Wait for all remaining threads.
    for thread in tqdm(iterable=independent_threads + repository_threads, desc='Waiting for threads to finish'):
        thread.join()

    # deactivate threading exception handling
    if os.getenv('THREADING_EXCEPTION_HANDLER'):
        unhandled_exit.deactivate()


if __name__ == '__main__':
    update()
