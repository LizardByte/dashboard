# standard imports
import json
from datetime import datetime, timezone

# lib imports
import pytest

# local imports
from src import builder


def _write_json(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding='utf-8')


def test_safe_name_preserves_owner_and_rejects_arbitrary_paths():
    assert builder._safe_name('owner/repo').replace('\\', '/') == 'owner/repo'
    with pytest.raises(ValueError):
        builder._safe_name('x/y/z/repo')


def test_load_rtd_repos_handles_missing_and_errors(tmp_path):
    assert builder._load_rtd_repos(str(tmp_path)) == set()

    bad = tmp_path / 'readthedocs' / 'projects.json'
    bad.parent.mkdir(parents=True)
    bad.write_text('{bad', encoding='utf-8')
    assert builder._load_rtd_repos(str(tmp_path)) == set()


def test_load_rtd_repos_parses_repo_names(tmp_path):
    path = tmp_path / 'readthedocs' / 'projects.json'
    _write_json(path, [
        {'repository': {'url': 'https://github.com/LizardByte/demo.git'}},
        {'repository': {'url': 'https://github.com/LizardByte/demo2'}},
    ])
    assert builder._load_rtd_repos(str(tmp_path)) == {'lizardbyte/demo', 'lizardbyte/demo2'}


@pytest.mark.parametrize(('coverage', 'color'), [
    (100, 'brightgreen'),
    (90, 'brightgreen'),
    (89.9, 'green'),
    (70, 'green'),
    (69.9, 'yellowgreen'),
    (50, 'yellowgreen'),
    (49.9, 'yellow'),
    (30, 'yellow'),
    (29.9, 'orange'),
    (10, 'orange'),
    (9.9, 'red'),
])
def test_coverage_badge_color(coverage, color):
    assert builder._coverage_badge_color(coverage) == color


def test_get_coverage_and_history(tmp_path):
    _write_json(tmp_path / 'codecov' / 'demo.json', {'totals': {'coverage': 81.5}})
    _write_json(tmp_path / 'codecov' / 'demo_coverage_trend.json', [
        {'timestamp': '2026-01-01', 'avg': 70},
        {'timestamp': '2026-01-02', 'avg': None},
    ])

    assert builder._get_coverage(str(tmp_path), 'demo') == pytest.approx(81.5)
    assert builder._collect_coverage_history(str(tmp_path), 'demo') == [
        {'repo': 'demo', 'date': '2026-01-01', 'coverage': 70.0},
    ]


def test_get_coverage_and_history_fallbacks(tmp_path):
    assert builder._get_coverage(str(tmp_path), 'demo') is None
    assert builder._collect_coverage_history(str(tmp_path), 'demo') == []

    _write_json(tmp_path / 'codecov' / 'demo.json', {'totals': {'coverage': 'bad'}})
    _write_json(tmp_path / 'codecov' / 'demo_coverage_trend.json', {'bad': 1})
    assert builder._get_coverage(str(tmp_path), 'demo') == pytest.approx(0.0)
    (tmp_path / 'codecov/demo.json').write_text('invalid JSON', encoding='utf-8')
    assert builder._get_coverage(str(tmp_path), 'demo') is None
    assert builder._collect_coverage_history(str(tmp_path), 'demo') == []


def test_get_languages_prs_commit_activity_and_star_history(tmp_path):
    _write_json(tmp_path / 'github' / 'languages' / 'demo.json', {'Python': 100})
    _write_json(tmp_path / 'github' / 'pulls' / 'demo.json', [{'number': 1}])
    _write_json(tmp_path / 'github' / 'issues' / 'demo.json', [{'number': 2}])
    _write_json(tmp_path / 'github' / 'commitActivity' / 'demo.json', [
        {'week': 0, 'total': 0},
        {'week': 86400, 'total': 3},
    ])
    _write_json(tmp_path / 'github' / 'starHistory' / 'demo.json', [{'date': '2026-01-01', 'stars': 5}])

    assert builder._get_languages(str(tmp_path), 'demo') == {'Python': 100}
    assert builder._get_prs(str(tmp_path), 'demo') == [{'number': 1}]
    assert builder._get_issues(str(tmp_path), 'demo') == [{'number': 2}]
    assert builder._get_commit_activity(str(tmp_path), 'demo') == [
        {'repo': 'demo', 'week': '1970-01-02', 'total': 3},
    ]
    assert builder._get_star_history(str(tmp_path), 'demo') == [
        {'repo': 'demo', 'date': '2026-01-01', 'stars': 5},
    ]


def test_get_languages_prs_commit_activity_and_star_history_fallbacks(tmp_path):
    assert builder._get_languages(str(tmp_path), 'demo') == {}
    assert builder._get_prs(str(tmp_path), 'demo') == []
    assert builder._get_issues(str(tmp_path), 'demo') is None
    assert builder._get_commit_activity(str(tmp_path), 'demo') == []
    assert builder._get_star_history(str(tmp_path), 'demo') == []

    bad_lang = tmp_path / 'github' / 'languages' / 'demo.json'
    bad_prs = tmp_path / 'github' / 'pulls' / 'demo.json'
    bad_issues = tmp_path / 'github' / 'issues' / 'demo.json'
    bad_commits = tmp_path / 'github' / 'commitActivity' / 'demo.json'
    bad_stars = tmp_path / 'github' / 'starHistory' / 'demo.json'
    for path in [bad_lang, bad_prs, bad_issues, bad_commits, bad_stars]:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{bad', encoding='utf-8')

    assert builder._get_languages(str(tmp_path), 'demo') == {}
    assert builder._get_prs(str(tmp_path), 'demo') == []
    assert builder._get_issues(str(tmp_path), 'demo') is None
    assert builder._get_commit_activity(str(tmp_path), 'demo') == []
    assert builder._get_star_history(str(tmp_path), 'demo') == []


def test_get_code_scanning_open_and_history(tmp_path):
    _write_json(tmp_path / 'github' / 'codeScanning' / 'demo.json', {'open': 3})
    _write_json(tmp_path / 'github' / 'codeScanningHistory' / 'demo.json', [
        {'date': '2026-01-01', 'open': 1},
        {'date': '2026-01-02', 'open': 3},
    ])

    assert builder._get_code_scanning_open(str(tmp_path), 'demo') == 3
    assert builder._get_code_scanning_history(str(tmp_path), 'demo') == [
        {'repo': 'demo', 'date': '2026-01-01', 'open': 1},
        {'repo': 'demo', 'date': '2026-01-02', 'open': 3},
    ]


def test_get_code_scanning_open_and_history_fallbacks(tmp_path):
    assert builder._get_code_scanning_open(str(tmp_path), 'demo') == 0
    assert builder._get_code_scanning_history(str(tmp_path), 'demo') == []

    _write_json(tmp_path / 'github' / 'codeScanning' / 'demo.json', {'open': 'x'})
    _write_json(tmp_path / 'github' / 'codeScanningHistory' / 'demo.json', [{'bad': 1}])
    assert builder._get_code_scanning_open(str(tmp_path), 'demo') == 0
    assert builder._get_code_scanning_history(str(tmp_path), 'demo') == []

    _write_json(tmp_path / 'github' / 'codeScanningHistory' / 'demo.json', [{'date': '2026-01-01', 'open': 'bad'}])
    assert builder._get_code_scanning_history(str(tmp_path), 'demo') == []


def test_build_repo_entry_computes_counts_and_license():
    repo = {
        'name': 'demo',
        'stargazers_count': 9,
        'forks_count': 2,
        'open_issues_count': 3,
        'language': 'Python',
        'topics': ['a'],
        'created_at': 'x',
        'updated_at': 'y',
    }
    out = builder._build_repo_entry(repo, 80.0, {'Python': 100}, [{'id': 1}], None, {'demo'}, 4)

    assert out['issues'] == 2
    assert out['issues_bot'] == 0
    assert out['issues_other'] == 2
    assert out['prs'] == 1
    assert out['license'] == 'No License'
    assert out['has_readthedocs'] is True
    assert out['code_scanning_open'] == 4

    repo['license'] = {'spdx_id': 'MIT'}
    assert builder._build_repo_entry(repo, 80.0, {}, [], [], set(), 0)['license'] == 'MIT'
    repo['license'] = {'name': 'Apache-2.0'}
    issues = [
        {'author': 'person', 'is_bot': False},
        {'author': 'renovate[bot]', 'is_bot': True},
        {'author': 'dependabot[bot]'},
    ]
    counted = builder._build_repo_entry(repo, 80.0, {}, [], issues, set(), 0)
    assert counted['license'] == 'Apache-2.0'
    assert counted['issues'] == 3
    assert counted['issues_bot'] == 2
    assert counted['issues_other'] == 1


def test_build_stars_badge_counts_public_repositories_once_across_organizations():
    repositories = [
        {'id': 1, 'full_name': 'LizardByte/Sunshine', 'stargazers_count': 1},
        {'id': 1, 'full_name': 'SunshineStream/Sunshine', 'stargazers_count': 1220},
        {'id': 2, 'full_name': 'Themerr/demo', 'archived': True, 'stargazers_count': 7},
        {'id': 3, 'full_name': 'KokoStreamTV/demo', 'fork': True, 'stargazers_count': 3},
        {'id': 4, 'full_name': 'LizardByte/private', 'private': True, 'stargazers_count': 9999},
        {'name': 'legacy', 'stargazers_count': 4},
        {'name': 'no-stars'},
    ]
    assert builder._build_stars_shields_badge(repositories, {}) == {
        'schemaVersion': 1, 'label': 'stars', 'message': '1,234', 'color': 'blue',
    }


def test_build_stars_badge_empty_inventory_and_missing_organization():
    assert builder._build_stars_shields_badge([], {})['message'] == '0'
    assert builder._build_stars_shields_badge([], {'organizations': [
        {'name': 'New', 'status': 'unavailable'},
    ]}) == {
        'schemaVersion': 1, 'label': 'stars', 'message': 'unavailable', 'color': 'lightgrey', 'isError': True,
    }


def test_build_stars_badge_preserves_cached_counts_during_registry_or_org_outages():
    collection = {'registry_fresh': False, 'organizations': [
        {'name': 'Cached', 'status': 'stale'},
        {'name': 'Fresh', 'status': 'ok', 'codecov_status': 'unavailable'},
    ]}
    repositories = [
        {'id': 1, 'full_name': 'Cached/demo', 'stargazers_count': 10},
        {'id': 2, 'full_name': 'Fresh/demo', 'stargazers_count': 20},
    ]
    assert builder._build_stars_shields_badge(repositories, collection)['message'] == '30'


@pytest.mark.parametrize('organizations', [[], [{'followers': 1234}, {'name': 'New'}]])
def test_build_followers_badge_requires_a_count_for_every_organization(organizations):
    assert builder._build_followers_shields_badge({'organizations': organizations}) == {
        'schemaVersion': 1, 'label': 'followers', 'message': 'unavailable', 'color': 'lightgrey', 'isError': True,
    }


def test_build_end_to_end(monkeypatch, tmp_path):
    base = tmp_path / 'gh-pages'
    template = tmp_path / 'gh-pages-template'
    data_dir = template / 'assets' / 'data'

    repos = [
        {
            'name': 'demo',
            'private': False,
            'archived': False,
            'open_issues_count': 1,
            'stargazers_count': 4,
            'forks_count': 2,
            'language': 'Python',
            'topics': [],
            'created_at': 'a',
            'updated_at': 'b',
            'fork': False,
            'license': {'name': 'MIT'},
        },
        {'name': 'skip-private', 'private': True, 'archived': False, 'stargazers_count': 1000},
        {'name': 'skip-archived', 'private': False, 'archived': True, 'stargazers_count': 6},
    ]
    _write_json(base / 'github' / 'repos.json', repos)
    _write_json(base / 'github' / 'catalog.json', {'organizations': [
        {'name': 'LizardByte', 'followers': 1199},
        {'name': 'SunshineStream', 'followers': 80},
    ]})
    _write_json(base / 'codecov' / 'demo.json', {'totals': {'coverage': 0}})
    _write_json(base / 'codecov' / 'demo_coverage_trend.json', [{'timestamp': '2026-01-03', 'avg': 91}])
    _write_json(base / 'github' / 'languages' / 'demo.json', {'Python': 100})
    _write_json(base / 'github' / 'pulls' / 'demo.json', [{'number': 7, 'title': 'PR'}])
    _write_json(base / 'github' / 'issues' / 'demo.json', [
        {'number': 1, 'author': 'person', 'is_bot': False},
        {'number': 2, 'author': 'LizardByte-bot', 'is_bot': True},
    ])
    _write_json(base / 'github' / 'commitActivity' / 'demo.json', [{'week': 86400, 'total': 2}])
    _write_json(base / 'github' / 'starHistory' / 'demo.json', [{'date': '2026-01-01', 'stars': 4}])
    _write_json(base / 'github' / 'codeScanning' / 'demo.json', {'open': 5})
    _write_json(base / 'github' / 'codeScanningHistory' / 'demo.json', [{'date': '2026-01-04', 'open': 5}])
    pr_metric_cache = {
        'repository': 'demo',
        'collected_at': '2026-01-05T00:00:00+00:00',
        'history_checkpoint': None,
        'pull_requests': [],
    }
    _write_json(base / 'github' / 'prMetrics' / 'demo.json', pr_metric_cache)
    _write_json(base / 'readthedocs' / 'projects.json', [
        {'repository': {'url': 'https://github.com/LizardByte/demo.git'}}])

    monkeypatch.setattr(builder, 'BASE_DIR', str(base))
    monkeypatch.setattr(builder, 'TEMPLATE_DIR', str(template))

    fixed_now = datetime(2026, 1, 5, tzinfo=timezone.utc)

    class FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed_now

    monkeypatch.setattr(builder, 'datetime', FixedDatetime)
    collection_log = 'https://github.com/LizardByte/dashboard/actions/runs/123/job/456'
    monkeypatch.setenv('DASHBOARD_COLLECTION_LOG_URL', collection_log)

    builder.build()

    built_repos = json.loads((data_dir / 'repos.json').read_text(encoding='utf-8'))
    assert len(built_repos) == 1
    assert built_repos[0]['coverage'] == pytest.approx(91.0)
    assert built_repos[0]['issues'] == 2
    assert built_repos[0]['issues_bot'] == 1
    assert built_repos[0]['issues_other'] == 1
    assert built_repos[0]['prs'] == 1
    assert json.loads((data_dir / 'prs.json').read_text()) == [{'repo': 'demo', 'number': 7, 'title': 'PR'}]
    assert built_repos[0]['code_scanning_open'] == 5

    built_history = json.loads((data_dir / 'code_scanning_history.json').read_text(encoding='utf-8'))
    assert built_history == [{'repo': 'demo', 'date': '2026-01-04', 'open': 5}]

    metadata = json.loads((data_dir / 'metadata.json').read_text(encoding='utf-8'))
    assert metadata['repo_count'] == 1
    assert metadata['updated_at'] == fixed_now.isoformat()
    assert metadata['scheduled_run_minutes_utc'] == list(range(0, 1440, 180))
    assert metadata['collection_log_url'] == collection_log
    assert metadata['pr_collection'] == {'demo': {
        'collected_at': pr_metric_cache['collected_at'], 'history_checkpoint': None,
    }}

    codecov_badge = json.loads((base / 'shields/codecov/demo.json').read_text(encoding='utf-8'))
    assert codecov_badge == {'schemaVersion': 1, 'label': 'codecov', 'message': '0%', 'color': 'red'}

    badge = json.loads((base / 'shields' / 'github' / 'stars.json').read_text(encoding='utf-8'))
    assert badge == {'schemaVersion': 1, 'label': 'stars', 'message': '10', 'color': 'blue'}
    badge = json.loads((base / 'shields' / 'github' / 'followers.json').read_text(encoding='utf-8'))
    assert badge == {'schemaVersion': 1, 'label': 'followers', 'message': '1,279', 'color': 'blue'}

    metrics = json.loads((data_dir / 'pr_metrics.json').read_text(encoding='utf-8'))
    assert metrics == {'demo': pr_metric_cache}
    assert json.loads((data_dir / 'azure_signing.json').read_text()) == {'status': 'disabled', 'daily': []}
    _write_json(base / 'azure' / 'signing.json', {
        'status': 'ready', 'collected_at': fixed_now.isoformat(),
        'resource_hash': 'internal-cache-state', 'finalized_dates': ['2026-01-04'],
        'daily': [{'date': '2026-01-04', 'completed': 8}],
    })
    builder.build()
    signing = json.loads((data_dir / 'azure_signing.json').read_text())
    assert signing['month_to_date'] == 8
    assert not signing['month_to_date_complete']
    assert 'resource_hash' not in signing
    assert 'finalized_dates' not in signing
    assert 'repo=demo' in (template / 'pr-metrics' / 'demo.html').read_text()
    assert json.loads((data_dir / 'pr_authors.json').read_text()) == {'demo': None, 'skip-archived': None}


def test_schedule_uses_workflow_minute_and_hour_step(monkeypatch, tmp_path):
    workflow = tmp_path / 'update-pages.yml'
    monkeypatch.setattr(builder, 'UPDATE_WORKFLOW', workflow)
    workflow.write_text("on:\n  schedule:\n    - cron: '17 */5 * * *'\n  workflow_dispatch:\n", encoding='utf-8')
    assert builder._scheduled_run_minutes_utc() == [17, 317, 617, 917, 1217]

    workflow.write_text("on:\n  schedule:\n    - cron: '17 */5 * * *'\n      timezone: America/New_York\n",
                        encoding='utf-8')
    assert builder._scheduled_run_minutes_utc() == []


def test_build_logs_error_when_repos_missing(monkeypatch, tmp_path):
    monkeypatch.setattr(builder, 'BASE_DIR', str(tmp_path / 'gh-pages'))
    monkeypatch.setattr(builder, 'TEMPLATE_DIR', str(tmp_path / 'gh-pages-template'))

    errors = []
    monkeypatch.setattr(builder.log, 'error', lambda msg: errors.append(msg))

    builder.build()

    assert errors
