"""Build consolidated dashboard data JSON files from raw collected data."""

# standard imports
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

# local imports
from src import BASE_DIR, TEMPLATE_DIR
from src import helpers
from src import pr_metrics
from src import azure_signing
from src import catalog
from src.logger import log

UPDATE_WORKFLOW = Path(__file__).resolve().parents[1] / '.github' / 'workflows' / 'update-pages.yml'

COVERAGE_BADGE_COLOR_THRESHOLDS = (
    (90, 'brightgreen'),
    (70, 'green'),
    (50, 'yellowgreen'),
    (30, 'yellow'),
    (10, 'orange'),
)


def _scheduled_run_minutes_utc() -> list[int]:
    """Expand the Update workflow's fixed-minute, stepped-hour UTC cron into daily slots."""
    schedule = re.search(
        r"(?m)^  schedule:\n    - cron: ['\"]([0-5]?\d) \*/([1-9]\d?) \* \* \*['\"]"
        r"[ \t]*(?:#[^\n]*)?\n(?=  \S|\S|\Z)",
        UPDATE_WORKFLOW.read_text(encoding='utf-8'),
    )
    if schedule is None:
        log.warning('Unsupported Update workflow schedule; omitting scheduled run times.')
        return []
    minute, hour_step = map(int, schedule.groups())
    return [60 * hour + minute for hour in range(0, 24, hour_step)]


def _safe_name(name: str) -> str:
    return catalog.safe_key(name)


def _load_rtd_repos(base_dir: str) -> set:
    rtd_repos = set()
    rtd_path = os.path.join(base_dir, 'readthedocs', 'projects.json')
    if not os.path.exists(rtd_path):
        return rtd_repos
    try:
        with open(rtd_path) as f:
            rtd_data = json.load(f)
        for project in rtd_data:
            git_url = project.get('repository', {}).get('url', '')
            repo_name = catalog.github_name(git_url)
            if repo_name:
                rtd_repos.add(repo_name.lower())
    except Exception:
        pass
    return rtd_repos


def _get_coverage(base_dir: str, key: str) -> float | None:
    """Read the cached coverage total, using None when no usable cache exists."""
    codecov_path = os.path.join(base_dir, 'codecov', f'{_safe_name(key)}.json')
    try:
        data = catalog.read_json(codecov_path, None)
    except (OSError, ValueError):
        return None
    if data is None:
        return None
    try:
        return float((data.get('totals') or {}).get('coverage', 0) or 0)
    except (AttributeError, TypeError, ValueError):
        return 0.0


def _coverage_badge_color(coverage: float) -> str:
    """Map coverage to the corresponding Shields.io color."""
    for minimum, color in COVERAGE_BADGE_COLOR_THRESHOLDS:
        if coverage >= minimum:
            return color
    return 'red'


def _write_codecov_badge(repo: dict, key: str, coverage: float):
    """Publish a Shields.io badge at the repository's catalog path."""
    badge_path = repo.get('dashboard_paths', {}).get('coverage_badge', f'shields/codecov/{key}.json')
    badge_key = _safe_name(badge_path.removeprefix('shields/codecov/').removesuffix('.json'))
    helpers.write_json_files(os.path.join(BASE_DIR, 'shields', 'codecov', badge_key), {
        'schemaVersion': 1,
        'label': 'codecov',
        'message': f'{coverage:g}%',
        'color': _coverage_badge_color(coverage),
    }, base_dir=BASE_DIR)


def _collect_coverage_history(base_dir: str, name: str) -> list:
    safe = _safe_name(name)
    trend_path = os.path.join(base_dir, 'codecov', f'{safe}_coverage_trend.json')
    if not os.path.exists(trend_path):
        return []
    try:
        with open(trend_path) as f:
            trend_data = json.load(f)
        return [
            {'repo': name, 'date': entry.get('timestamp'), 'coverage': float(entry['avg'])}
            for entry in trend_data
            if entry.get('avg') is not None
        ]
    except Exception:
        return []


def _get_languages(base_dir: str, name: str) -> dict:
    safe = _safe_name(name)
    lang_path = os.path.join(base_dir, 'github', 'languages', f'{safe}.json')
    if not os.path.exists(lang_path):
        return {}
    try:
        with open(lang_path) as f:
            return json.load(f)
    except Exception:
        return {}


def _get_prs(base_dir: str, name: str, cache: dict | None = None) -> list:
    # History can finish after the updater saved its open PRs. Use the same snapshot as the metrics export.
    if pr_metrics.cache_is_fresh(cache, datetime.now(timezone.utc)):
        return pr_metrics.open_pull_summaries(cache)

    safe = _safe_name(name)
    pulls_path = os.path.join(base_dir, 'github', 'pulls', f'{safe}.json')
    if not os.path.exists(pulls_path):
        return []
    try:
        with open(pulls_path) as f:
            return json.load(f)
    except Exception:
        return []


def _get_issues(base_dir: str, name: str) -> list | None:
    safe = _safe_name(name)
    issues_path = os.path.join(base_dir, 'github', 'issues', f'{safe}.json')
    if not os.path.exists(issues_path):
        return None
    try:
        with open(issues_path) as f:
            return json.load(f)
    except Exception:
        return None


def _get_commit_activity(base_dir: str, name: str) -> list:
    """
    Read cached commit activity for a repo and return flat weekly records.

    Parameters
    ----------
    base_dir : str
        Root directory containing the gh-pages data.
    name : str
        Repository name.

    Returns
    -------
    list
        List of dicts with keys ``repo``, ``week`` (ISO date), and ``total``.
    """
    safe = _safe_name(name)
    path = os.path.join(base_dir, 'github', 'commitActivity', f'{safe}.json')
    if not os.path.exists(path):
        return []
    try:
        with open(path) as f:
            data = json.load(f)
        result = []
        for entry in data:
            week_ts = entry.get('week')
            total = entry.get('total', 0)
            if week_ts and total > 0:
                week_str = datetime.fromtimestamp(week_ts, tz=timezone.utc).strftime('%Y-%m-%d')
                result.append({'repo': name, 'week': week_str, 'total': total})
        return result
    except Exception:
        return []


def _get_star_history(base_dir: str, name: str) -> list:
    """
    Read the cached sampled star history for a repo.

    Parameters
    ----------
    base_dir : str
        Root directory containing the gh-pages data.
    name : str
        Repository name.

    Returns
    -------
    list
        List of dicts with keys ``repo``, ``date``, and ``stars``.
    """
    safe = _safe_name(name)
    path = os.path.join(base_dir, 'github', 'starHistory', f'{safe}.json')
    if not os.path.exists(path):
        return []
    try:
        with open(path) as f:
            data = json.load(f)
        return [{'repo': name, 'date': e['date'], 'stars': e['stars']} for e in data]
    except Exception:
        return []


def _get_code_scanning_open(base_dir: str, name: str) -> int:
    safe = _safe_name(name)
    path = os.path.join(base_dir, 'github', 'codeScanning', f'{safe}.json')
    if not os.path.exists(path):
        return 0
    try:
        with open(path) as f:
            data = json.load(f)
        return int(data.get('open', 0) or 0)
    except Exception:
        return 0


def _get_code_scanning_history(base_dir: str, name: str) -> list:
    safe = _safe_name(name)
    path = os.path.join(base_dir, 'github', 'codeScanningHistory', f'{safe}.json')
    if not os.path.exists(path):
        return []
    try:
        with open(path) as f:
            data = json.load(f)
        return [
            {'repo': name, 'date': entry['date'], 'open': int(entry['open'])}
            for entry in data
            if isinstance(entry, dict) and entry.get('date')
        ]
    except Exception:
        return []


def _build_repo_entry(
        repo: dict,
        coverage: float,
        languages: dict,
        prs: list,
        issues: list | None,
        rtd_repos: set,
        code_scanning_open: int,
) -> dict:
    name = catalog.full_name(repo)
    pr_count = len(prs)
    if issues is None:
        open_issues_total = repo.get('open_issues_count', 0)
        issue_count = max(0, open_issues_total - pr_count)
        bot_issue_count = 0
        other_issue_count = issue_count
    else:
        issue_count = len(issues)
        bot_issue_count = sum(
            1 for issue in issues
            if issue.get('is_bot') or helpers.is_bot_issue_author(issue.get('author'), issue.get('author_type'))
        )
        other_issue_count = max(0, issue_count - bot_issue_count)

    license_info = repo.get('license')
    license_name = 'No License'
    if license_info:
        license_name = license_info.get('name') or license_info.get('spdx_id') or 'No License'

    return {
        'name': name,
        'id': repo.get('id'),
        'owner': (repo.get('owner') or {}).get('login'),
        'full_name': name,
        'html_url': repo.get('html_url'),
        'stars': repo.get('stargazers_count', 0),
        'forks': repo.get('forks_count', 0),
        'issues': issue_count,
        'issues_bot': bot_issue_count,
        'issues_other': other_issue_count,
        'prs': pr_count,
        'license': license_name,
        'coverage': coverage,
        'language': repo.get('language'),
        'languages': languages,
        'code_scanning_open': code_scanning_open,
        'archived': repo.get('archived', False),
        'fork': repo.get('fork', False),
        'topics': repo.get('topics', []),
        'has_readthedocs': any(alias.lower() in rtd_repos for alias in [name, *repo.get('dashboard_aliases', [])]),
        'created_at': repo.get('created_at'),
        'updated_at': repo.get('updated_at'),
    }


def _github_count_badge(label: str, total: int | None) -> dict:
    """Build a Shields.io badge for a complete GitHub count."""
    badge = {'schemaVersion': 1, 'label': label}
    if total is None:
        return {**badge, 'message': 'unavailable', 'color': 'lightgrey', 'isError': True}
    return {**badge, 'message': f'{total:,}', 'color': 'blue'}


def _build_stars_shields_badge(repositories: list, collection: dict) -> dict:
    """Count each public repository once, including archived repos, across the shared org registry."""
    if any(org.get('status') == 'unavailable' for org in collection.get('organizations', [])):
        return _github_count_badge('stars', None)

    public_repositories = {}
    for repo in repositories:
        if not repo.get('private'):
            identity = repo.get('id') or catalog.full_name(repo).casefold()
            public_repositories[identity] = repo
    total = sum(repo.get('stargazers_count', 0) for repo in public_repositories.values())
    return _github_count_badge('stars', total)


def _build_followers_shields_badge(collection: dict) -> dict:
    """Sum the latest known follower counts across the shared org registry."""
    counts = [org.get('followers') for org in collection.get('organizations', [])]
    total = sum(counts) if counts and None not in counts else None
    return _github_count_badge('followers', total)


def build():
    """
    Read raw data collected by updater.py and write dashboard-ready JSON files
    into gh-pages-template/assets/data/ for consumption by the Jekyll site's JavaScript.
    """
    log.info('Building dashboard data...')

    repos_path = os.path.join(BASE_DIR, 'github', 'repos.json')
    if not os.path.exists(repos_path):
        log.error(f'Repos file not found: {repos_path}')
        return

    with open(repos_path) as f:
        raw_repos = json.load(f)

    rtd_repos = _load_rtd_repos(BASE_DIR)
    repos = []
    prs_all = []
    coverage_history = []
    commit_activity = []
    star_history = []
    code_scanning_history = []
    pr_metric_caches = {}

    for repo in raw_repos:
        if repo.get('private'):
            continue

        key = catalog.cache_key(repo)
        cached_coverage = _get_coverage(BASE_DIR, key)
        if cached_coverage is not None:
            _write_codecov_badge(repo, key, cached_coverage)
        if repo.get('archived'):
            continue

        name = catalog.full_name(repo)
        coverage = cached_coverage or 0.0
        coverage_hist = _collect_coverage_history(BASE_DIR, key)
        coverage_history.extend({**entry, 'repo': name} for entry in coverage_hist)
        if not coverage and coverage_hist:
            coverage = max(coverage_hist, key=lambda e: e.get('date', '')).get('coverage', 0.0)
        languages = _get_languages(BASE_DIR, key)
        issues = _get_issues(BASE_DIR, key)
        commit_activity.extend({**entry, 'repo': name} for entry in _get_commit_activity(BASE_DIR, key))
        star_history.extend({**entry, 'repo': name} for entry in _get_star_history(BASE_DIR, key))
        code_scanning_open = _get_code_scanning_open(BASE_DIR, key)
        code_scanning_history.extend({**entry, 'repo': name} for entry in _get_code_scanning_history(BASE_DIR, key))
        if pr_metrics.is_active_repo(repo):
            pr_metric_caches[name] = pr_metrics.report_cache(BASE_DIR, repo)
        prs = _get_prs(BASE_DIR, key, pr_metric_caches.get(name))

        repos.append(_build_repo_entry(repo, coverage, languages, prs, issues, rtd_repos, code_scanning_open))
        prs_all.extend({'repo': name, **pr} for pr in prs)

    data_dir = os.path.join(TEMPLATE_DIR, 'assets', 'data')
    os.makedirs(data_dir, exist_ok=True)

    def write_json(filename, data):
        path = os.path.join(data_dir, filename)
        with open(path, 'w') as f:
            json.dump(data, f)
        log.info(f'Written: {path}')

    write_json('repos.json', repos)
    write_json('prs.json', prs_all)
    write_json('coverage_history.json', coverage_history)
    write_json('commit_activity.json', commit_activity)
    write_json('star_history.json', star_history)
    write_json('code_scanning_history.json', code_scanning_history)
    write_json('pr_metrics.json', pr_metric_caches)
    write_json('pr_authors.json', {
        catalog.full_name(repo): pr_metrics.author_counts(BASE_DIR, repo)
        for repo in raw_repos if not repo.get('private')
    })
    write_json('azure_signing.json', azure_signing.load_data(BASE_DIR))
    now = datetime.now(timezone.utc)
    collection = catalog.read_json(os.path.join(BASE_DIR, 'github', 'catalog.json'), {})
    write_json('metadata.json', {
        'updated_at': now.isoformat(),
        'scheduled_run_minutes_utc': _scheduled_run_minutes_utc(),
        'repo_count': len(repos),
        'organization_status': collection.get('organizations', []),
        'registry_fresh': collection.get('registry_fresh', True),
        'collection_log_url': os.getenv('DASHBOARD_COLLECTION_LOG_URL'),
        'pr_collection': {
            name: None if cache is None else {
                key: cache[key] for key in ('collected_at', 'history_checkpoint') if key in cache
            }
            for name, cache in pr_metric_caches.items()
        },
    })
    helpers.write_json_files(
        os.path.join(BASE_DIR, 'shields', 'github', 'stars'),
        _build_stars_shields_badge(raw_repos, collection),
        base_dir=BASE_DIR,
    )
    helpers.write_json_files(
        os.path.join(BASE_DIR, 'shields', 'github', 'followers'),
        _build_followers_shields_badge(collection),
        base_dir=BASE_DIR,
    )
    pr_metrics.write_redirects(TEMPLATE_DIR, raw_repos)

    log.info('Dashboard build complete.')


if __name__ == '__main__':
    build()
