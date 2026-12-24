# standard imports
import json
from datetime import datetime, timedelta, timezone
from threading import Event
from types import SimpleNamespace

# lib imports
import pytest

# local imports
from src import helpers, pr_metrics


class FakeResponse:
    def __init__(self, payload=None, status=200, text='error', error=None):
        self.payload = payload if payload is not None else {}
        self.status_code = status
        self.text = text
        self.error = error

    def json(self):
        if self.error:
            raise self.error
        return self.payload


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def post(self, **kwargs):
        self.calls.append(kwargs)
        return self.responses.pop(0)


def _node(number=1, state='OPEN', updated='2026-03-01T00:00:00Z', reviews=None, reactions=None):
    reviews = reviews if reviews is not None else []
    reactions = reactions if reactions is not None else []
    approvals = [review for review in reviews if review.get('state') == 'APPROVED']
    return {
        'number': number,
        'title': f'PR {number}',
        'url': f'https://github.com/LizardByte/demo/pull/{number}',
        'state': state,
        'isDraft': False,
        'createdAt': '2026-01-01T00:00:00Z',
        'updatedAt': updated,
        'closedAt': None,
        'mergedAt': None,
        'additions': 10,
        'deletions': 2,
        'changedFiles': 3,
        'reviewDecision': None,
        'author': {'login': 'author'},
        'reviews': {'totalCount': len(reviews), 'nodes': reviews},
        'approvals': {'nodes': approvals},
        'reactionGroups': reactions,
    }


def _pull(number, state='open', **overrides):
    pull = {
        'repository': 'demo',
        'number': number,
        'title': f'PR {number}',
        'url': f'https://github.com/LizardByte/demo/pull/{number}',
        'state': state,
        'draft': False,
        'author': 'author',
        'created_at': '2026-01-01T00:00:00+00:00',
        'updated_at': '2026-03-01T00:00:00+00:00',
        'closed_at': None,
        'merged_at': None,
        'additions': 10,
        'deletions': 2,
        'changed_files': 3,
        'labels': [],
        'review_count': 0,
        'review_decision': None,
        'first_review_at': None,
        'first_approval_at': None,
        'reactions': [],
    }
    pull.update(overrides)
    return pull


def test_datetime_and_active_repo_helpers():
    assert pr_metrics._parse_datetime(None) is None
    assert pr_metrics._parse_datetime('2026-01-01T00:00:00').tzinfo == timezone.utc
    parsed = pr_metrics._parse_datetime('2026-01-01T00:00:00Z')
    assert pr_metrics._isoformat(parsed) == '2026-01-01T00:00:00+00:00'
    assert pr_metrics._isoformat(None) is None
    assert pr_metrics.is_active_repo({'topics': None})
    assert not pr_metrics.is_active_repo({'private': True})
    assert not pr_metrics.is_active_repo({'archived': True})
    assert not pr_metrics.is_active_repo({'topics': ['package-manager']})


def test_cache_helpers(monkeypatch, tmp_path):
    now = datetime(2026, 3, 20, tzinfo=timezone.utc)
    assert pr_metrics.cache_path(str(tmp_path), 'x/demo').endswith(('prMetrics\\x\\demo', 'prMetrics/x/demo'))
    assert pr_metrics.load_cache(str(tmp_path), 'demo') is None
    assert not pr_metrics.cache_is_fresh(None, now)

    path = tmp_path / 'github' / 'prMetrics' / 'demo.json'
    path.parent.mkdir(parents=True)
    path.write_text('{bad', encoding='utf-8')
    assert pr_metrics.load_cache(str(tmp_path), 'demo') is None
    path.write_text('[]', encoding='utf-8')
    assert pr_metrics.load_cache(str(tmp_path), 'demo') is None

    cache = {
        'cache_version': pr_metrics.CACHE_VERSION,
        'history_days': pr_metrics.HISTORY_DAYS,
        'collected_at': (now - timedelta(minutes=5)).isoformat(),
        'pull_requests': [],
    }
    path.write_text(json.dumps(cache), encoding='utf-8')
    assert pr_metrics.load_cache(str(tmp_path), 'demo') == cache
    assert pr_metrics.cache_is_fresh(cache, now)

    assert not pr_metrics.cache_is_fresh({**cache, 'cache_version': 1}, now)
    assert not pr_metrics.cache_is_fresh({**cache, 'history_days': 1}, now)
    assert not pr_metrics.cache_is_fresh({**cache, 'collected_at': 'bad'}, now)
    assert not pr_metrics.cache_is_fresh(
        {**cache, 'collected_at': (now - pr_metrics.CACHE_MAX_AGE).isoformat()}, now)
    assert not pr_metrics.cache_is_fresh(
        {**cache, 'collected_at': (now + timedelta(seconds=1)).isoformat()}, now)


def test_graphql_connection_success_and_errors():
    connection = {'nodes': [], 'pageInfo': {'hasNextPage': False}}
    session = FakeSession([FakeResponse({'data': {'repository': {'pullRequests': connection}}})])
    assert pr_metrics._graphql_connection(session, {'A': 'b'}, {'name': 'demo'}) == connection
    assert session.calls[0]['url'] == pr_metrics.GRAPHQL_URL

    invalid_session = FakeSession([FakeResponse(error=ValueError('bad'))])
    with pytest.raises(RuntimeError, match='Invalid'):
        pr_metrics._graphql_connection(invalid_session, {}, {})

    graphql_error_session = FakeSession([FakeResponse({'errors': [{'message': 'bad'}]})])
    with pytest.raises(RuntimeError, match='failed'):
        pr_metrics._graphql_connection(graphql_error_session, {}, {})

    http_error_session = FakeSession([FakeResponse({'message': 'bad'}, status=500)])
    with pytest.raises(RuntimeError, match='failed'):
        pr_metrics._graphql_connection(http_error_session, {}, {})

    missing_repo_session = FakeSession([FakeResponse({'data': {'repository': None}})])
    with pytest.raises(RuntimeError, match='did not include'):
        pr_metrics._graphql_connection(missing_repo_session, {}, {})


def test_normalize_pull_handles_reviews_and_missing_optional_data():
    reviews = [
        {'state': 'COMMENTED', 'submittedAt': '2026-01-03T00:00:00Z', 'author': {'login': 'r1'}},
        {'state': 'APPROVED', 'submittedAt': '2026-01-02T00:00:00Z', 'author': {'login': 'r2'}},
        {'state': 'PENDING', 'submittedAt': None, 'author': None},
    ]
    node = _node(reviews=reviews, reactions=[
        {'content': 'THUMBS_UP', 'reactors': {'totalCount': 2}},
        {'content': 'HEART', 'reactors': {'totalCount': 0}},
        {'reactors': {'totalCount': 1}},
    ])
    normalized = pr_metrics._normalize_pull('demo', node)
    assert normalized['author'] == 'author'
    assert normalized['review_count'] == 3
    assert normalized['first_review_at'] == '2026-01-02T00:00:00+00:00'
    assert normalized['first_approval_at'] == '2026-01-02T00:00:00+00:00'
    assert normalized['reactions'] == [{'content': 'THUMBS_UP', 'count': 2}]

    minimal = _node(number=2, reviews=[])
    minimal.update({
        'title': None,
        'url': None,
        'state': None,
        'isDraft': 1,
        'additions': None,
        'deletions': None,
        'changedFiles': None,
        'author': None,
        'reviews': None,
        'approvals': None,
        'reactionGroups': None,
    })
    normalized_minimal = pr_metrics._normalize_pull('demo', minimal)
    assert normalized_minimal['title'] == ''
    assert normalized_minimal['state'] == ''
    assert normalized_minimal['draft'] is True
    assert normalized_minimal['author'] is None
    assert normalized_minimal['review_count'] == 0


def test_fetch_connection_paginates_and_stops_at_cutoff(monkeypatch):
    repo = SimpleNamespace(name='demo', owner=SimpleNamespace(login='LizardByte'))
    first = datetime(2026, 3, 20, tzinfo=timezone.utc)
    second = first + timedelta(seconds=1)
    observations = iter([first, second])

    class PageClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return next(observations)

    pages = [
        {
            'nodes': [_node(5, updated='2026-03-02T00:00:00Z'), _node(1, updated='2026-03-01T00:00:00Z')],
            'pageInfo': {'hasNextPage': True, 'endCursor': 'next'},
        },
        {
            'nodes': [
                _node(2, updated=None),
                _node(3, updated='2025-01-01T00:00:00Z'),
                _node(4, updated='2026-02-01T00:00:00Z'),
            ],
            'pageInfo': {'hasNextPage': True, 'endCursor': 'unused'},
        },
    ]
    variables = []

    def fake_connection(session, headers, current_variables):
        variables.append(current_variables)
        return pages.pop(0)

    monkeypatch.setattr(pr_metrics, '_graphql_connection', fake_connection)
    monkeypatch.setattr(pr_metrics, 'datetime', PageClock)
    pulls = pr_metrics._fetch_connection(
        repo, {}, object(), ['CLOSED'], datetime(2026, 1, 1, tzinfo=timezone.utc))

    assert [pull['number'] for pull in pulls] == [5, 1, 2]
    assert [pull['author_observed_at'] for pull in pulls] == [first.isoformat(), first.isoformat(), second.isoformat()]
    assert variables[0]['cursor'] is None
    assert variables[1]['cursor'] == 'next'


def test_fetch_connection_requires_cursor(monkeypatch):
    repo = SimpleNamespace(name='demo', owner=SimpleNamespace(login='LizardByte'))
    monkeypatch.setattr(
        pr_metrics,
        '_graphql_connection',
        lambda *args: {'nodes': [], 'pageInfo': {'hasNextPage': True}},
    )
    with pytest.raises(RuntimeError, match='end cursor'):
        pr_metrics._fetch_connection(repo, {}, object(), ['OPEN'])


def test_fetch_repository_combines_deduplicates_and_sorts(monkeypatch):
    now = datetime(2026, 3, 20, tzinfo=timezone.utc)
    repo = SimpleNamespace(name='demo', owner=SimpleNamespace(login='LizardByte'))
    calls = []

    def fake_fetch(repository, headers, session, states, cutoff=None):
        calls.append((states, cutoff))
        if states == ['OPEN']:
            return [_pull(1, updated_at='2026-03-01T00:00:00+00:00')]
        return [
            _pull(1, state='merged', updated_at='2026-02-01T00:00:00+00:00'),
            _pull(2, state='merged', updated_at='2026-03-10T00:00:00+00:00'),
        ]

    monkeypatch.setattr(pr_metrics, '_fetch_connection', fake_fetch)
    pulls = pr_metrics.fetch_repository(repo, {}, object(), now)['pull_requests']

    assert [pull['number'] for pull in pulls] == [2, 1]
    assert calls[0] == (['OPEN'], None)
    assert calls[1][0] == ['CLOSED', 'MERGED']
    assert calls[1][1] == now - timedelta(days=pr_metrics.HISTORY_DAYS)


def test_refresh_repository_uses_fresh_cache_and_writes_stale_cache(monkeypatch, tmp_path):
    now = datetime(2026, 3, 20, tzinfo=timezone.utc)
    repo = SimpleNamespace(name='demo', owner=SimpleNamespace(login='LizardByte'))
    fresh = {
        'repository': 'demo',
        'collected_at': (now - timedelta(minutes=5)).isoformat(),
        'cache_version': pr_metrics.CACHE_VERSION,
        'history_days': pr_metrics.HISTORY_DAYS,
        'pull_requests': [],
    }
    path = tmp_path / 'github' / 'prMetrics' / 'demo.json'
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(fresh), encoding='utf-8')
    monkeypatch.setattr(pr_metrics, '_fetch_connection', lambda *args: pytest.fail('unexpected fetch'))
    assert not pr_metrics.refresh_repository(repo, str(tmp_path), {}, object(), now)

    path.write_text(json.dumps({**fresh, 'collected_at': '2026-01-01T00:00:00+00:00'}), encoding='utf-8')
    monkeypatch.setattr(pr_metrics, '_fetch_connection', lambda *args: [_pull(1)])
    assert pr_metrics.refresh_repository(repo, str(tmp_path), {}, object(), now)
    written = json.loads(path.read_text(encoding='utf-8'))
    assert written['pull_requests'][0]['number'] == 1
    assert written['collected_at'] == now.isoformat()
    assert written['cache_version'] == pr_metrics.CACHE_VERSION

    path.unlink()
    assert pr_metrics.refresh_repository(repo, str(tmp_path), {}, object())


def test_normalize_decisions_bots_and_checks():
    node = _node()
    node.update({
        'latestOpinionatedReviews': {'nodes': [{'state': 'APPROVED'}]},
        'author': {'id': 'bot1', 'login': 'renovate', '__typename': 'Bot'},
        'commits': {'nodes': [{'commit': {'statusCheckRollup': {'state': 'FAILURE'}}}]},
    })
    normalized = pr_metrics._normalize_pull('demo', node)
    assert normalized['review_decision'] == 'APPROVED'
    assert normalized['is_bot']
    assert normalized['author_id'] == 'bot1'
    assert normalized['author'] == 'renovate[bot]'
    assert normalized['check_state'] == 'FAILURE'
    node['latestOpinionatedReviews']['nodes'].append({'state': 'CHANGES_REQUESTED'})
    node['commits']['nodes'][0]['commit']['statusCheckRollup'] = None
    assert pr_metrics._normalize_pull('demo', node)['review_decision'] == 'CHANGES_REQUESTED'
    assert pr_metrics._normalize_pull('demo', node)['check_state'] == 'NONE'
    node['reviewDecision'] = 'REVIEW_REQUIRED'
    assert pr_metrics._normalize_pull('demo', node)['review_decision'] == 'REVIEW_REQUIRED'
    assert pr_metrics._normalize_pull('demo', _node())['check_state'] is None


def test_comment_count_and_public_closing_issues():
    node = _node()
    node['totalCommentsCount'] = 12
    node['closingIssuesReferences'] = {
        'nodes': [
            {'number': 1, 'repository': {'nameWithOwner': 'LizardByte/demo', 'isPrivate': False}},
            {'number': 2, 'repository': {'nameWithOwner': 'Other/project', 'isPrivate': False}},
            {'number': 3, 'repository': {'nameWithOwner': 'Other/private', 'isPrivate': True}},
            None,
        ],
        'pageInfo': {'hasNextPage': True},
    }
    normalized = pr_metrics._normalize_pull('demo', node)
    assert normalized['comment_count'] == 12
    assert normalized['closing_issues'] == [
        {'repository': 'LizardByte/demo', 'number': 1},
        {'repository': 'Other/project', 'number': 2},
    ]
    assert normalized['more_closing_issues']
    assert pr_metrics._normalize_pull('demo', _node())['comment_count'] is None


def test_ci_includes_all_checks_and_statuses_without_paginating_jobs():
    node = _node()
    rollup = {
        'state': 'PENDING',
        'contexts': {
            'totalCount': 124,
            'checkRunCountsByState': [
                {'state': 'SUCCESS', 'count': 115}, {'state': 'SKIPPED', 'count': 5},
                {'state': 'IN_PROGRESS', 'count': 1},
            ],
            'statusContextCountsByState': [{'state': 'SUCCESS', 'count': 3}],
        },
    }
    node['commits'] = {'nodes': [{'commit': {'statusCheckRollup': rollup}}]}
    normalized = pr_metrics._normalize_pull('demo', node)
    assert normalized['check_state'] == 'PENDING'
    assert normalized['check_success'] == 118
    assert normalized['check_total'] == 124


def test_open_snapshot_supplies_main_dashboard_fields(fake_repo, tmp_path, monkeypatch):
    from src import builder, updater
    node = _node()
    node.update({'labels': {'nodes': [{'name': 'fix'}]}, 'assignees': {'nodes': [{'login': 'alice'}]},
                 'milestone': {'title': 'v1'}})
    pages = [
        FakeResponse({'data': {'repository': {'pullRequests': {'nodes': [node]}}}}),
        FakeResponse({'data': {'repository': {'pullRequests': {'nodes': [_node(2, 'CLOSED')]}}}}),
    ]
    session = FakeSession(pages)
    monkeypatch.setattr(updater, 'BASE_DIR', str(tmp_path))
    pr_metrics.refresh_repository(fake_repo, str(tmp_path), {}, session)
    assert session.calls[0]['json']['variables']['open']
    assert not session.calls[1]['json']['variables']['open']
    summaries = updater._collect_open_pulls(fake_repo)
    assert summaries == [{
        'number': 1, 'title': 'PR 1', 'author': 'author', 'labels': ['fix'], 'assignees': ['alice'],
        'milestone': 'v1', 'created_at': node['createdAt'], 'updated_at': node['updatedAt'], 'draft': False,
    }]
    cache = pr_metrics.report_cache(str(tmp_path), fake_repo.raw_data)
    assert builder._get_prs(str(tmp_path), 'demo', cache) == summaries


def test_incremental_refresh_reconciles_reopened_and_completed_pulls(monkeypatch, fake_repo):
    now = datetime(2026, 3, 20, tzinfo=timezone.utc)
    last = now - timedelta(hours=3)
    cache = {
        'cache_version': pr_metrics.CACHE_VERSION, 'history_days': pr_metrics.HISTORY_DAYS,
        'collected_at': last.isoformat(), 'pull_requests': [
            _pull(1, state='closed'), _pull(2), _pull(3, state='merged', author_observed_at=last.isoformat()),
            _pull(4, state='closed', updated_at='2024-01-01T00:00:00Z'), _pull(5),
        ],
    }

    def fetch(repo, headers, session, states, cutoff=None):
        if states == ['OPEN']:
            return [_pull(1)]
        assert cutoff == last - timedelta(days=1)
        return [_pull(2, state='merged')]

    monkeypatch.setattr(pr_metrics, '_fetch_connection', fetch)
    pulls = pr_metrics.fetch_repository(fake_repo, {}, object(), now, cache)['pull_requests']
    assert {pr['number']: pr['state'] for pr in pulls} == {1: 'open', 2: 'merged', 3: 'merged'}
    assert next(pr for pr in pulls if pr['number'] == 3)['author_observed_at'] == last.isoformat()


def test_history_failure_preserves_fresh_backlog_and_retries_from_last_success(monkeypatch, fake_repo):
    now = datetime(2026, 3, 20, tzinfo=timezone.utc)
    last = now - timedelta(days=3)
    cache = {
        'cache_version': pr_metrics.CACHE_VERSION, 'history_days': pr_metrics.HISTORY_DAYS,
        'collected_at': last.isoformat(), 'pull_requests': [_pull(1), _pull(2, state='merged')],
    }
    session = FakeSession([
        FakeResponse({'data': {'repository': {'pullRequests': {'nodes': [_node(3)]}}}}),
        FakeResponse(status=502),
    ])
    partial = pr_metrics.fetch_repository(fake_repo, {}, session, now, cache)
    assert partial['history_checkpoint'] == last.isoformat()
    assert {pr['number'] for pr in partial['pull_requests']} == {2, 3}

    def retry(repository, headers, session, states, cutoff=None):
        if states == ['OPEN']:
            return [_pull(3)]
        assert cutoff == last - pr_metrics.HISTORY_OVERLAP
        return [_pull(1, state='merged')]

    monkeypatch.setattr(pr_metrics, '_fetch_connection', retry)
    complete = pr_metrics.fetch_repository(fake_repo, {}, object(), now, partial)
    assert {pr['number'] for pr in complete['pull_requests']} == {1, 2, 3}
    assert 'history_checkpoint' not in complete


def test_history_timeout_publishes_fresh_backlog_before_worker_finishes(monkeypatch, fake_repo, tmp_path):
    from src import builder, updater
    now = datetime.now(timezone.utc)
    checkpoint = (now - timedelta(days=3)).isoformat()
    path = tmp_path / 'github/prMetrics/demo.json'
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({
        'cache_version': pr_metrics.CACHE_VERSION, 'history_days': pr_metrics.HISTORY_DAYS,
        'collected_at': (now - timedelta(hours=2)).isoformat(), 'history_checkpoint': checkpoint,
        'pull_requests': [_pull(1), _pull(2, state='merged', updated_at=checkpoint)],
    }))
    started, release, finished = Event(), Event(), Event()

    def fetch(repo, headers, session, states, cutoff=None):
        if states == ['OPEN']:
            return [_pull(3, assignees=[], milestone=None, updated_at=now.isoformat())]
        started.set()
        assert release.wait(10)
        return [_pull(1, state='closed'), _pull(3, state='merged', merged_at=now.isoformat())]

    def refresh():
        try:
            return pr_metrics.refresh_repository(fake_repo, str(tmp_path), {}, object(), now)
        finally:
            finished.set()

    monkeypatch.setattr(updater, 'BASE_DIR', str(tmp_path))
    monkeypatch.setattr(pr_metrics, '_fetch_connection', fetch)
    try:
        assert updater._run_github_repo_step(fake_repo, 'PR metrics', refresh, timeout=0.1) is None
        assert started.wait(5)
        partial = pr_metrics.load_cache(str(tmp_path), 'demo')
        assert [pr['number'] for pr in partial['pull_requests']] == [3, 2]
        assert partial['history_checkpoint'] == checkpoint
        copied = updater._collect_open_pulls(fake_repo)
        assert [pr['number'] for pr in copied] == [3]
        helpers.write_json_files(tmp_path / 'github/pulls/demo', copied, base_dir=tmp_path)
    finally:
        release.set()
        finished.wait(5)

    complete = pr_metrics.load_cache(str(tmp_path), 'demo')
    assert 'history_checkpoint' not in complete
    assert {pr['number'] for pr in complete['pull_requests']} == {1, 2, 3}

    # The earlier open summary is now obsolete. Both exports must use the same snapshot.
    template = tmp_path / 'site'
    monkeypatch.setattr(builder, 'BASE_DIR', str(tmp_path))
    monkeypatch.setattr(builder, 'TEMPLATE_DIR', str(template))
    helpers.write_json_files(tmp_path / 'github/repos', [fake_repo.raw_data], base_dir=tmp_path)
    builder.build()
    data = template / 'assets/data'
    metrics = json.loads((data / 'pr_metrics.json').read_text())['demo']
    assert {pr['number']: pr['state'] for pr in metrics['pull_requests']} == {1: 'closed', 2: 'merged', 3: 'merged'}
    assert json.loads((data / 'prs.json').read_text()) == []
    assert json.loads((data / 'repos.json').read_text())[0]['prs'] == 0


def test_atomic_cache_preserves_backlog_if_final_write_fails(monkeypatch, fake_repo, tmp_path):
    # A serialization error after writing part of the JSON must leave a readable cache.
    responses = iter([[_pull(1)], [_pull(2, state='merged', title=object())]])
    monkeypatch.setattr(pr_metrics, '_fetch_connection', lambda *args: next(responses))
    directory = str(tmp_path)
    session = object()
    with pytest.raises(TypeError, match='JSON serializable'):
        pr_metrics.refresh_repository(fake_repo, directory, {}, session)
    partial = pr_metrics.load_cache(directory, 'demo')
    assert partial['pull_requests'] == [_pull(1)]
    assert partial['history_checkpoint'] is None
    assert [path.name for path in (tmp_path / 'github/prMetrics').iterdir()] == ['demo.json']


def test_report_rebuilds_canonical_links_and_redirects(tmp_path):
    repo = {'name': 'demo', 'full_name': 'New/demo', 'dashboard_key': 'old', 'dashboard_aliases': ['Old/demo']}
    path = tmp_path / 'github/prMetrics/old.json'
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({'pull_requests': [
        _pull(1, author='renovate'), _pull(2, author='person'), _pull(3, is_bot=False),
    ]}))
    cache = pr_metrics.report_cache(str(tmp_path), repo)
    assert cache['repository'] == 'New/demo'
    first, second, third = cache['pull_requests']
    assert first['url'] == 'https://github.com/New/demo/pull/1'
    assert first['repository'] == 'New/demo'
    assert first['is_bot']
    assert second.get('is_bot') is None
    assert third['is_bot'] is False

    directory = tmp_path / 'pr-metrics'
    directory.mkdir()
    (directory / 'index.md').write_text('---\npermalink: /pr-metrics/\n---')
    (directory / 'keep.txt').write_text('keep')
    pr_metrics.write_redirects(str(tmp_path), [repo])
    assert not (directory / 'index.md').exists()
    assert (directory / 'keep.txt').exists()
    for route in ['old', 'Old/demo', 'New/demo']:
        html = (directory / f'{route}.html').read_text()
        assert f'permalink: /pr-metrics/{route}/' in html
        assert 'http-equiv="refresh"' in html
        assert "{{ '/pr-metrics/' | relative_url }}?repo=New%2Fdemo" in html


def _author_page(nodes, total=3, more=False, cursor='next'):
    page = {
        'nodes': [{'number': number, 'author': {'id': author} if author else None} for number, author in nodes],
        'totalCount': total, 'pageInfo': {'hasNextPage': more, 'endCursor': cursor},
    }
    return FakeResponse({'data': {'repository': {'pullRequests': page}}})


def test_all_time_authors_reuse_history_and_preserve_last_complete_cache(tmp_path, fake_repo):
    directory = str(tmp_path)
    repo = fake_repo.raw_data
    assert pr_metrics.author_counts(directory, repo) is None
    file = tmp_path / 'github/prAuthors/demo.json'
    file.parent.mkdir(parents=True)
    file.write_text('malformed')
    session = FakeSession([_author_page([(1, 'A'), (2, None)], more=True), _author_page([(3, 'A')])])
    pr_metrics.refresh_authors(fake_repo, directory, {}, session)
    assert session.calls[1]['json']['variables']['cursor'] == 'next'
    assert 'states: [MERGED]' in session.calls[0]['json']['query']
    assert pr_metrics.author_counts(directory, repo)['counts'] == {'A': 2}

    # Updates on old PRs do not double count them or obscure a merge on a later page.
    session = FakeSession([_author_page([(1, 'A')], 4, True), _author_page([(4, 'B')], 4, True)])
    pr_metrics.refresh_authors(fake_repo, directory, {}, session)
    assert pr_metrics.author_counts(directory, repo)['counts'] == {'A': 2, 'B': 1}
    for page in [_author_page([], 2), _author_page([], 5, True, None)]:
        session = FakeSession([page])
        with pytest.raises(RuntimeError):
            pr_metrics.refresh_authors(fake_repo, directory, {}, session)
    assert pr_metrics.author_counts(directory, repo)['counts'] == {'A': 2, 'B': 1}
