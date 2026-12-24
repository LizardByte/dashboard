"""Collect pull-request snapshots for the dashboard."""

# standard imports
import json
import os
from collections import Counter
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

# lib imports
import requests

# local imports
from src import helpers, catalog
from src.logger import log

GRAPHQL_URL = 'https://api.github.com/graphql'
CACHE_VERSION = 4
HISTORY_DAYS = 365
CACHE_MAX_AGE = timedelta(hours=1)
# Revisit recent completions to pick up checks that finished after a PR closed.
HISTORY_OVERLAP = timedelta(days=1)

PULL_REQUEST_QUERY = """
query($owner: String!, $name: String!, $states: [PullRequestState!], $cursor: String, $open: Boolean!) {
  repository(owner: $owner, name: $name) {
    pullRequests(
      first: 40
      after: $cursor
      states: $states
      orderBy: {field: UPDATED_AT, direction: DESC}
    ) {
      nodes {
        number
        title
        url
        state
        isDraft
        createdAt
        updatedAt
        closedAt
        mergedAt
        additions
        deletions
        changedFiles
        totalCommentsCount
        closingIssuesReferences(first: 100) {
          nodes { number repository { nameWithOwner isPrivate } }
          pageInfo { hasNextPage }
        }
        reviewDecision
        author { login __typename ... on Node { id } }
        labels(first: 100) @include(if: $open) { nodes { name } }
        assignees(first: 100) @include(if: $open) { nodes { login } }
        milestone @include(if: $open) { title }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: 1) {
                  totalCount
                  checkRunCountsByState { state count }
                  statusContextCountsByState { state count }
                }
              }
            }
          }
        }
        latestOpinionatedReviews(first: 100) {
          nodes { state }
        }
        reviews(
          first: 1
          states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]
        ) {
          totalCount
          nodes {
            submittedAt
          }
        }
        approvals: reviews(first: 1, states: [APPROVED]) {
          nodes { submittedAt }
        }
        reactionGroups {
          content
          reactors(first: 1) { totalCount }
        }
      }
      pageInfo {
        endCursor
        hasNextPage
      }
    }
  }
}
"""


MERGED_AUTHORS_QUERY = """
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, states: [MERGED], after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount
      nodes { number author { ... on Node { id } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}
"""


def _parse_datetime(value: str | None) -> datetime | None:
    """Parse a GitHub timestamp into an aware datetime."""
    if not value:
        return None
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _isoformat(value: datetime | None) -> str | None:
    """Return a UTC ISO timestamp when a datetime is present."""
    return value.astimezone(timezone.utc).isoformat() if value else None


def is_active_repo(repo: dict) -> bool:
    """Return whether a repository belongs in the public dashboard metrics."""
    topics = repo.get('topics') or []
    return not repo.get('private') and not repo.get('archived') and 'package-manager' not in topics


def cache_path(base_dir: str, repository: str) -> str:
    """Return the cache path without its JSON extension."""
    return os.path.join(base_dir, 'github', 'prMetrics', catalog.safe_key(repository))


def load_cache(base_dir: str, repository: str) -> dict | None:
    """Load a valid repository metrics cache, returning ``None`` on failure."""
    try:
        with open(f'{cache_path(base_dir, repository)}.json', encoding='utf-8') as cache_file:
            cache = json.load(cache_file)
        if isinstance(cache, dict) and isinstance(cache.get('pull_requests'), list):
            return cache
    except Exception:
        pass
    return None


def _cache_time(cache: dict | None) -> datetime | None:
    """Only reuse history collected with the current schema and retention window."""
    if (
            not cache
            or cache.get('cache_version') != CACHE_VERSION
            or cache.get('history_days') != HISTORY_DAYS
    ):
        return None
    try:
        return _parse_datetime(cache.get('collected_at'))
    except (AttributeError, ValueError):
        return None


def cache_is_fresh(cache: dict | None, now: datetime) -> bool:
    """Skip rapid repeat builds, but refresh open PRs on every scheduled run."""
    collected_at = _cache_time(cache)
    return collected_at is not None and timedelta(0) <= now - collected_at < CACHE_MAX_AGE


def open_pull_summaries(cache: dict) -> list[dict]:
    """Project the open rows in this snapshot into the main dashboard's PR format."""
    fields = ('number', 'title', 'author', 'labels', 'assignees', 'created_at', 'updated_at', 'draft', 'milestone')
    return [{key: pr[key] for key in fields} for pr in cache['pull_requests'] if pr['state'] == 'open']


def _graphql_connection(session, headers: dict, variables: dict, query: str = PULL_REQUEST_QUERY) -> dict:
    """Request one pull-request connection page from GitHub GraphQL."""
    response = session.post(
        url=GRAPHQL_URL,
        json={'query': query, 'variables': variables},
        headers=headers,
    )
    try:
        payload = response.json()
    except Exception as error:
        raise RuntimeError(f'Invalid GitHub GraphQL response: {response.text}') from error

    if response.status_code != 200 or payload.get('errors'):
        detail = payload.get('errors') or payload
        raise RuntimeError(f'GitHub GraphQL request failed: {detail}')

    repository = (payload.get('data') or {}).get('repository')
    if repository is None:
        raise RuntimeError('GitHub GraphQL response did not include the repository')
    return repository['pullRequests']


def _review_decision(pull: dict) -> str | None:
    """Prefer GitHub's decision, including a requirement for a new review after an approval."""
    if pull.get('reviewDecision'):
        return pull['reviewDecision']
    # Repositories without required reviews can have approvals but no aggregate decision.
    opinions = {node['state'] for node in (pull.get('latestOpinionatedReviews') or {}).get('nodes') or []}
    for decision in ('CHANGES_REQUESTED', 'APPROVED'):
        if decision in opinions:
            return decision
    return None


def _check_fields(pull: dict) -> dict:
    """Use GitHub's aggregate counts across all check runs and commit statuses."""
    commits = (pull.get('commits') or {}).get('nodes')
    if not commits:
        return {'check_state': None}
    rollup = commits[0]['commit']['statusCheckRollup']
    if not rollup:
        return {'check_state': 'NONE'}
    fields = {'check_state': rollup['state']}
    contexts = rollup.get('contexts')
    if contexts:
        fields['check_total'] = contexts['totalCount']
        fields['check_success'] = sum(
            item['count'] for group in ('checkRunCountsByState', 'statusContextCountsByState')
            for item in contexts[group] if item['state'] == 'SUCCESS'
        )
    return fields


def _closing_issues(connection: dict | None) -> dict:
    """Publish public issue references only, even if the collector can see private repositories."""
    if connection is None:
        return {}
    return {
        'closing_issues': [
            {'repository': issue['repository']['nameWithOwner'], 'number': issue['number']}
            for issue in connection['nodes'] if issue and not issue['repository']['isPrivate']
        ],
        'more_closing_issues': connection['pageInfo']['hasNextPage'],
    }


def _author_fields(author: dict) -> dict:
    """Match REST's GitHub App logins and distinguish them from similarly named people."""
    login = author.get('login')
    if author.get('__typename') == 'Bot' and login and not login.endswith('[bot]'):
        login += '[bot]'
    return {
        'author': login,
        'author_id': author.get('id'),
        'is_bot': helpers.is_bot_issue_author(author.get('login'), author.get('__typename')) if author else None,
    }


def _open_pull_fields(pull: dict) -> dict:
    """Extract the additional fields used by the main dashboard's open PR table."""
    return {
        'labels': [label['name'] for label in (pull.get('labels') or {}).get('nodes') or []],
        'assignees': [user['login'] for user in (pull.get('assignees') or {}).get('nodes') or []],
        'milestone': (pull.get('milestone') or {}).get('title'),
    }


def _normalize_pull(repository: str, pull: dict) -> dict:
    """Convert a GraphQL pull-request node into the stable cache schema."""
    review_times = _review_timestamps(pull.get('reviews'))
    approval_times = _review_timestamps(pull.get('approvals'))
    reactions = _reaction_counts(pull.get('reactionGroups'))

    normalized = {
        'repository': repository,
        'number': pull['number'],
        'title': pull.get('title') or '',
        'url': pull.get('url') or '',
        'state': (pull.get('state') or '').lower(),
        'draft': bool(pull.get('isDraft')),
        **_author_fields(pull.get('author') or {}),
        **_check_fields(pull),
        **_closing_issues(pull.get('closingIssuesReferences')),
        'comment_count': pull.get('totalCommentsCount'),
        'created_at': pull.get('createdAt'),
        'updated_at': pull.get('updatedAt'),
        'closed_at': pull.get('closedAt'),
        'merged_at': pull.get('mergedAt'),
        'additions': int(pull.get('additions') or 0),
        'deletions': int(pull.get('deletions') or 0),
        'changed_files': int(pull.get('changedFiles') or 0),
        'review_count': int((pull.get('reviews') or {}).get('totalCount') or 0),
        'review_decision': _review_decision(pull),
        'first_review_at': _isoformat(review_times[0]) if review_times else None,
        'first_approval_at': _isoformat(approval_times[0]) if approval_times else None,
        'reactions': reactions,
    }
    if normalized['state'] == 'open':
        normalized.update(_open_pull_fields(pull))
    return normalized


def _review_timestamps(connection: dict | None) -> list[datetime]:
    """Return sorted submitted timestamps from a GraphQL review connection."""
    timestamps = [
        _parse_datetime(review.get('submittedAt'))
        for review in (connection or {}).get('nodes') or []
        if review.get('submittedAt')
    ]
    return sorted(timestamp for timestamp in timestamps if timestamp is not None)


def _reaction_counts(groups: list[dict] | None) -> list[dict]:
    """Normalize non-zero GraphQL reaction groups."""
    reactions = []
    for group in groups or []:
        count = int((group.get('reactors') or {}).get('totalCount') or 0)
        if group.get('content') and count:
            reactions.append({'content': group['content'], 'count': count})
    return reactions


def _fetch_connection(
        repository,
        headers: dict,
        session,
        states: list[str],
        cutoff: datetime | None = None,
) -> list[dict]:
    """Fetch and normalize one state group, stopping once updated records cross the cutoff."""
    cursor = None
    pulls = []

    while True:
        connection = _graphql_connection(session, headers, {
            'owner': repository.owner.login,
            'name': repository.name,
            'states': states,
            'open': 'OPEN' in states,
            'cursor': cursor,
        })
        # GitHub returns the current login even on PRs whose last activity predates a rename.
        observed_at = datetime.now(timezone.utc).isoformat()
        reached_cutoff = False
        for pull in connection.get('nodes') or []:
            updated_at = _parse_datetime(pull.get('updatedAt'))
            if cutoff and updated_at and updated_at < cutoff:
                reached_cutoff = True
                break
            name = catalog.full_name(getattr(repository, 'raw_data', {'name': repository.name}))
            pulls.append({**_normalize_pull(name, pull), 'author_observed_at': observed_at})

        page_info = connection.get('pageInfo') or {}
        if reached_cutoff or not page_info.get('hasNextPage'):
            break
        cursor = page_info.get('endCursor')
        if not cursor:
            raise RuntimeError('GitHub GraphQL pagination did not return an end cursor')

    return pulls


def _cached_completions(cache: dict, cutoff: datetime) -> dict[int, dict]:
    """Keep completed PRs in the retention window until a newer snapshot replaces them."""
    return {
        pull['number']: pull for pull in cache['pull_requests']
        if pull['state'] != 'open' and (_parse_datetime(pull.get('updated_at')) or cutoff) >= cutoff
    }


def _sorted_pulls(pulls: dict[int, dict]) -> list[dict]:
    return sorted(pulls.values(), key=lambda pull: pull.get('updated_at') or '', reverse=True)


def fetch_repository(
        repository, headers: dict, session, now: datetime, cache: dict | None = None, *,
        save_open: Callable[[dict], None] | None = None,
) -> dict:
    """Replace the open set independently of the slower completed history refresh."""
    open_pulls = _fetch_connection(repository, headers, session, ['OPEN'])
    cutoff = (now - timedelta(days=HISTORY_DAYS)).replace(microsecond=0)
    collected_at = _cache_time(cache)
    if collected_at and 'history_checkpoint' in cache:
        collected_at = _parse_datetime(cache['history_checkpoint'])
    incremental = collected_at and cutoff < collected_at <= now
    since = max(cutoff, collected_at - HISTORY_OVERLAP) if incremental else cutoff
    snapshot = {
        'repository': catalog.full_name(getattr(repository, 'raw_data', {'name': repository.name})),
        'collected_at': now.isoformat(),
        'cache_version': CACHE_VERSION,
        'history_days': HISTORY_DAYS,
    }
    # Publish the open set before history pagination can exhaust the updater's time budget.
    # Reopened PRs supersede cached closures, and a retry starts at the last successful refresh.
    backlog = _cached_completions(cache, cutoff) if cache else {}
    backlog.update((pull['number'], pull) for pull in open_pulls)
    partial = {
        **snapshot,
        'history_checkpoint': _isoformat(collected_at),
        'pull_requests': _sorted_pulls(backlog),
    }
    if save_open is not None:
        save_open(partial)

    try:
        completed = _fetch_connection(repository, headers, session, ['CLOSED', 'MERGED'], since)
    except (RuntimeError, requests.RequestException) as error:
        log.warning(f'Could not refresh completed PRs for {repository.name}: {error}')
        return partial

    # A full refresh replaces old history. PRs completed between queries supersede the open rows.
    if not incremental:
        backlog = {pull['number']: pull for pull in open_pulls}
    backlog.update((pull['number'], pull) for pull in completed)
    return {**snapshot, 'pull_requests': _sorted_pulls(backlog)}


def refresh_repository(repository, base_dir: str, headers: dict, session, now: datetime | None = None) -> bool:
    """Refresh one repository cache when stale, returning whether it was written."""
    now = now or datetime.now(tz=timezone.utc)
    key = catalog.cache_key(repository)
    existing = load_cache(base_dir, key)
    if cache_is_fresh(existing, now) and 'history_checkpoint' not in existing:
        return False

    def save(snapshot: dict) -> None:
        helpers.write_json_files(cache_path(base_dir, key), snapshot, base_dir=base_dir, atomic=True)

    snapshot = fetch_repository(repository, headers, session, now, existing, save_open=save)
    save(snapshot)
    return True


def _author_path(base_dir: str, repository) -> str:
    return os.path.join(base_dir, 'github', 'prAuthors', catalog.safe_key(catalog.cache_key(repository)))


def _load_authors(base_dir: str, repository) -> dict:
    try:
        return catalog.read_json(_author_path(base_dir, repository) + '.json', {})
    except (OSError, ValueError):
        return {}


def refresh_authors(repository, base_dir: str, headers: dict, session) -> None:
    """Index all merges by immutable PR number and author ID, independently of the activity window."""
    previous = _load_authors(base_dir, repository).get('merges', {})
    seen = {}
    cursor = None
    while True:
        page = _graphql_connection(session, headers, {
            'owner': repository.owner.login, 'name': repository.name, 'cursor': cursor,
        }, MERGED_AUTHORS_QUERY)
        for node in page['nodes']:
            # Deleted accounts count toward the repository total but have no attributable author.
            seen[str(node['number'])] = (node.get('author') or {}).get('id')
        info = page['pageInfo']
        if not info['hasNextPage']:
            if len(seen) != page['totalCount']:
                raise RuntimeError('Incomplete merged pull request history')
            break
        # Merged PRs cannot reopen. Stop once all additions are accounted for, even
        # when comments on old PRs push the newest merges off the first page.
        combined = previous | seen
        if len(combined) == page['totalCount']:
            seen = combined
            break
        cursor = info['endCursor']
        if not cursor:
            raise RuntimeError('Missing merged history cursor')

    helpers.write_json_files(_author_path(base_dir, repository), {
        'collected_at': datetime.now(timezone.utc).isoformat(), 'merges': seen,
    }, base_dir=base_dir)


def author_counts(base_dir: str, repo: dict) -> dict | None:
    """Publish only totals, retaining the incremental index in the collector cache."""
    cache = _load_authors(base_dir, repo)
    if 'merges' not in cache:
        return None
    return {
        'collected_at': cache['collected_at'],
        'counts': Counter(author for author in cache['merges'].values() if author),
    }


def report_cache(base_dir: str, repo: dict) -> dict | None:
    """Use the current owner and name even for snapshots from before a transfer."""
    cache = load_cache(base_dir, catalog.cache_key(repo))
    if cache is None:
        return None
    repository = catalog.full_name(repo)
    full_name = repository if '/' in repository else f'LizardByte/{repository}'
    cache['repository'] = repository
    for pull in cache['pull_requests']:
        pull['repository'] = repository
        pull['url'] = f"https://github.com/{full_name}/pull/{pull['number']}"
        # GraphQL's old login-only snapshots omitted the [bot] suffix and account type.
        login = pull.get('author')
        if 'is_bot' not in pull and login:
            if helpers.is_bot_issue_author(login) or login.lower() in {'dependabot', 'renovate', 'copilot-swe-agent'}:
                pull['is_bot'] = True
    return cache


def write_redirects(template_dir: str, repos: list[dict]) -> None:
    """Preserve bookmarked report URLs as redirects to the single filtered dashboard."""
    report_dir = Path(template_dir) / 'pr-metrics'
    routes = {}
    for repo in repos:
        if is_active_repo(repo):
            name = catalog.full_name(repo)
            for alias in [catalog.cache_key(repo), *repo.get('dashboard_aliases', [])]:
                routes.setdefault(alias, name)
            routes[name] = name

    expected = set()
    for route, repository in routes.items():
        destination = report_dir / f'{catalog.safe_key(route)}.html'
        expected.add(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        url = "{{ '/pr-metrics/' | relative_url }}?repo=" + quote(repository, safe='')
        destination.write_text(
            '---\nlayout: null\n'
            f'permalink: /pr-metrics/{route}/\n---\n'
            '<!doctype html><meta charset="utf-8"><title>Pull Request Metrics</title>\n'
            f'<meta http-equiv="refresh" content="0;url={url}">\n'
            f'<a href="{url}">View pull requests for {repository}</a>\n',
            encoding='utf-8',
        )

    # Remove only generated redirects and reports left by earlier local builds.
    for existing in report_dir.rglob('*'):
        if existing.suffix in {'.md', '.html'} and existing not in expected and existing.is_file():
            if 'permalink: /pr-metrics/' in existing.read_text(encoding='utf-8'):
                existing.unlink()
