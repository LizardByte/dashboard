const fs = require('node:fs');
const path = require('node:path');
const { initialize, loadReport, compare, duration } = require('../gh-pages-template/assets/js/pr-metrics.js');

const template = fs.readFileSync(path.join(__dirname, '../gh-pages-template/pr-metrics.html'), 'utf8').split('---')[2];
const date = day => `2026-03-${String(day).padStart(2, '0')}T00:00:00Z`;
const metadata = {
    updated_at: date(20), registry_fresh: true, organization_status: [{name: 'Org', status: 'ok'}],
};
const cache = (...pulls) => ({collected_at: date(20), pull_requests: pulls});
const merges = counts => ({collected_at: date(20), counts});
const historyData = {
    'Org/demo': merges({A: 25, B: 2}),
    'Other/demo': merges({A: 4}),
    'Other/archived': merges({A: 100, B: 5}),
};

function pull(number, overrides = {}) {
    return {
        number, title: 'PR ' + number, state: 'open', draft: false,
        created_at: date(18), updated_at: date(19), merged_at: null, closed_at: null,
        author: 'Alice', author_id: 'A', is_bot: false,
        review_count: 0, review_decision: 'REVIEW_REQUIRED', check_state: 'SUCCESS',
        additions: 12, deletions: 3, changed_files: 4, reactions: [],
        ...overrides,
    };
}

const datasets = {
    'Org/demo': cache(
        pull(10, {title: '<img src=x> [test] | *', url: 'https://github.com/Old/demo/pull/10', check_state: 'FAILURE',
            reactions: [{content: 'HEART', count: 2}]}),
        pull(2, {draft: true, author: 'robot', author_id: 'B', is_bot: true, check_state: 'PENDING'}),
        pull(3, {review_count: 1, review_decision: null, check_state: 'NONE'}),
        pull(4, {review_count: 2, first_approval_at: date(19), check_state: 'EXPECTED'}),
        pull(5, {review_count: 1, review_decision: 'APPROVED', check_state: 'SUCCESS'}),
        pull(6, {review_count: 1, review_decision: 'CHANGES_REQUESTED', check_state: 'ERROR'}),
        pull(7, {state: 'merged', merged_at: date(20), review_count: 1, first_review_at: date(19),
            first_approval_at: date(19)}),
        pull(8, {state: 'closed', closed_at: date(19)}),
        pull(9, {state: 'merged', created_at: date(15), merged_at: date(19)}),
        pull(11, {state: 'closed', created_at: '2024-01-01', closed_at: '2025-01-01'}),
    ),
    'Other/demo': cache(
        pull(2, {created_at: '2025-01-01', updated_at: '2026-02-18', closed_at: date(19), review_decision: null}),
    ),
};

const find = selector => document.querySelector(selector);
const rows = () => [...document.querySelectorAll('#results tbody tr')];
const click = selector => find(selector).click();
const value = id => find('#' + id).value;
const total = key => Number(find(`[data-metric="${key}"] strong`).textContent);
const cell = (key, index = 0) => rows()[index].querySelector(`[data-column="${key}"]`);
const start = (data = datasets, meta = metadata, authors = historyData) => initialize(find('#metrics'), data, meta, authors);

function change(id, value) {
    const input = find('#' + id);
    input.value = value;
    input.dispatchEvent(new Event(id === 'q' ? 'input' : 'change', {bubbles: true}));
}

beforeEach(() => {
    document.body.innerHTML = template;
    history.replaceState(null, '', '/dashboard/pr-metrics/');
});

afterEach(() => {
    delete global.fetch;
});

test('each view exposes named controls, column headers and a readable result count or heading', () => {
    start();
    expect(find('fieldset#totals').getAttribute('aria-label')).toBe('Open pull request counts');
    expect(find('fieldset#views').getAttribute('aria-label')).toBe('View');
    const region = find('#results section[aria-label="Sortable results"]');
    expect(region.hasAttribute('tabindex')).toBe(false);
    change('repo', 'Other/demo');
    for (const [view, label] of [['pulls', 'Pull request'], ['authors', 'Author'], ['repos', 'Repository']]) {
        click(`[data-view="${view}"]`);
        const headers = region.querySelectorAll('thead th[scope="col"] button');
        expect(headers).toHaveLength(rows()[0].cells.length);
        expect(headers[0].textContent).toBe(label);
        expect(find('#count').textContent).toBe('1 ' + label.toLowerCase());
    }
    click('[data-view="activity"]');
    change('days', '30');
    expect(find('#activity h2').textContent).toBe('Last 30 days');
});

test('current decisions, review activity and readiness are distinct and drill down to exact rows', () => {
    start();
    expect(rows()).toHaveLength(7);
    expect(['open', 'ready', 'draft', 'needs', 'approved', 'changes', 'failed'].map(total)).toEqual([7, 6, 1, 2, 1, 1, 2]);
    expect(cell('review').textContent).toContain('Not reviewed');
    expect(cell('review', 3).textContent).toContain('Review required');
    expect(cell('review', 3).textContent).not.toContain('Approved');
    expect(cell('ci', 2).textContent).toBe('No checks');
    expect(cell('reactionCount').textContent).toContain('❤️ 2');
    expect(cell('title').querySelector('img')).toBeNull();
    expect(cell('title').textContent).toContain('<img src=x>');
    const url = 'https://github.com/Org/demo/pull/10';
    expect(cell('title').querySelector('a').href).toBe(url);
    expect(cell('ci').querySelector('a').href).toBe(url + '/checks');
    for (const key of ['needs', 'draft', 'approved', 'changes', 'failed', 'ready', 'open']) {
        click(`[data-metric="${key}"]`);
        expect(rows()).toHaveLength(total(key));
        expect(find(`[data-metric="${key}"]`).getAttribute('aria-pressed')).toBe('true');
    }
    change('review', 'reviewed');
    expect(rows()).toHaveLength(4);
    change('review', 'awaiting');
    expect(rows()).toHaveLength(2);
    change('review', 'required');
    expect(rows()).toHaveLength(3);
    change('review', '');
    change('state', 'stale');
    expect(rows()).toHaveLength(1);
    expect(cell('number').firstChild.href).toBe('https://github.com/Other/demo/pull/2');
    change('state', 'all');
    expect(rows()).toHaveLength(10);
});

test('author and repository totals follow scope, include zeroes and keep all-time counts independent of the window', () => {
    start();
    expect(cell('repoMerges').textContent).toBe('25');
    expect(cell('orgMerges').textContent).toBe('129');
    expect(cell('repoMerges', 6).textContent).toBe('4');
    click('[data-view="authors"]');
    expect(rows()).toHaveLength(2);
    expect(cell('name').textContent).toBe('Alice');
    expect(cell('submitted').textContent).toBe('8');
    expect(cell('merged').textContent).toBe('2');
    expect(cell('approved').textContent).toBe('1');
    expect(cell('repoMerges')).toBeNull();
    change('repo', 'Org/demo');
    change('days', '7');
    expect(cell('repoMerges').textContent).toBe('25');
    expect(cell('orgMerges').textContent).toBe('129');
    expect(cell('open').textContent).toBe('5');
    click('[title="Sort by This repo"]');
    change('repo', '');
    expect(find('[aria-sort]').textContent).toBe('Open');
    change('repo', 'Org/demo');
    cell('submitted').firstChild.click();
    expect(value('author')).toBe('id:A');
    expect(value('state')).toBe('submitted');
    expect(rows()).toHaveLength(8);
    expect(location.search).toContain('repo=Org%2Fdemo');
    change('org', 'Other');
    expect(value('repo')).toBe('');
    expect(find('#empty').hidden).toBe(false);
    click('[data-view="repos"]');
    expect(cell('name').textContent).toBe('Other/demo');
    cell('name').firstChild.click();
    expect(value('repo')).toBe('Other/demo');
    cell('open').firstChild.click();
    expect(rows()).toHaveLength(1);
    click('#reset');
    expect(location.search).toBe('');
    change('account', 'Bot');
    expect(rows()).toHaveLength(1);
    expect(cell('author').textContent).toContain('Bot');
    cell('author').firstChild.click();
    expect(value('author')).toBe('id:B');
    cell('title').querySelector('button').click();
    expect(value('repo')).toBe('Org/demo');
    click('[data-view="authors"]');
    cell('name').firstChild.click();
    expect(cell('orgMerges').textContent).toBe('7');
    expect(cell('repoMerges').textContent).toBe('2');
    expect(cell('median').textContent).toBe('—');
});

test('a renamed account keeps its PRs and merge totals when another account takes its old login', () => {
    history.replaceState(null, '', '?view=authors&repo=Org%2Fdemo');
    start({'Org/demo': cache(
        pull(1, {author: 'Old', state: 'merged', updated_at: date(18), merged_at: date(18)}),
        pull(2, {author: 'New', updated_at: date(17), created_at: date(16)}),
        pull(3, {author: 'Old', author_id: 'B'}),
    )});
    const summary = index => ['name', 'submitted', 'open', 'merged', 'repoMerges', 'orgMerges']
        .map(key => cell(key, index).textContent);
    click('[title="Sort by Author"]');
    expect(rows()).toHaveLength(2);
    expect(summary(0)).toEqual(['New', '2', '1', '1', '25', '129']);
    expect(summary(1)).toEqual(['Old', '1', '1', '0', '2', '7']);
    cell('submitted').firstChild.click();
    expect(value('author')).toBe('id:A');
    expect(new URLSearchParams(location.search).get('author')).toBe('id:A');
    expect(rows().map(row => row.querySelector('[data-column="number"]').textContent)).toEqual(['#1', '#2']);
    expect(cell('author').textContent).toBe('New');
    change('author', '');
    click('[data-view="authors"]');
    cell('name', 1).firstChild.click();
    expect(value('author')).toBe('id:B');
    cell('open').firstChild.click();
    expect(rows()).toHaveLength(1);
    expect(cell('number').textContent).toBe('#3');
});

test('restores an account filter across repositories and keeps login-only records separate', () => {
    history.replaceState(null, '', '?author=id%3AA&state=all&repo=Org%2Fdemo');
    start({
        'Other/demo': cache(pull(1, {author: 'New'})),
        'Org/demo': cache(
            pull(2, {author: 'Old', state: 'merged', merged_at: date(19)}),
            pull(3, {author: 'Old', author_id: null}),
        ),
    });
    expect(rows()).toHaveLength(1);
    expect(cell('author').textContent).toBe('New');
    expect(cell('repoMerges').textContent).toBe('25');
    change('author', 'login:Old');
    expect(rows()).toHaveLength(1);
    expect(cell('number').textContent).toBe('#3');
    expect(cell('orgMerges').textContent).toBe('—');
});

test('the most recently observed login wins even when the completed PR last changed earlier', () => {
    start({
        'Other/demo': {...cache(pull(1, {author: 'Old', author_observed_at: date(19)})), collected_at: date(19)},
        'Org/demo': cache(pull(2, {
            author: 'New', state: 'merged', updated_at: date(18), merged_at: date(18), author_observed_at: date(20),
        })),
    });
    expect(cell('author').textContent).toBe('New');
    change('repo', 'Org/demo');
    change('state', 'merged');
    expect(cell('author').textContent).toBe('New');
    expect(find('#author option[value="id:A"]').textContent).toBe('New');
    click('[data-view="authors"]');
    expect(cell('name').textContent).toBe('New');
});

test('history uses distinct UTC event dates, not updates or last closure of a reopened PR', () => {
    start();
    click('[data-view="activity"]');
    const outcomes = () => Array.from(document.querySelectorAll('#outcomes strong'), node => node.textContent);
    expect(outcomes()).toEqual(['9', '2', '1', '1', '1', '66.7%']);
    expect(find('#lines').textContent).toContain('+24 / −6');
    const leadTimes = Array.from(document.querySelectorAll('#activity tbody tr:last-child td'), el => el.textContent);
    expect(leadTimes).toEqual(['Merge', '2', '3.0 d', '3.5 d']);
    click('#outcomes button:nth-child(4)');
    expect(rows()).toHaveLength(1);
    expect(cell('number').textContent).toBe('#9');
    click('[data-view="activity"]');
    change('org', 'Other');
    expect(outcomes()).toEqual(['0', '0', '0', '0', '0', '—']);
    expect(find('#activity tbody').textContent).toContain('—');
    click('[data-view="pulls"]');
    expect(rows()).toHaveLength(0);
});

test('restores valid filters, escapes searches and resets them when opening a summary', () => {
    history.replaceState(null, '', '?view=authors&days=7&q=PR+2&state=bad&repo=Org%2Fdemo&review=none');
    start();
    expect(value('days')).toBe('7');
    expect(value('state')).toBe('open');
    expect(find('#filters').hidden).toBe(true);
    click('[data-view="pulls"]');
    expect(rows()).toHaveLength(1);
    expect(cell('author').textContent).toContain('robot');
    change('q', '  #10  ');
    expect(cell('number').textContent).toBe('#10');
    change('ci', 'Passed');
    expect(rows()).toHaveLength(0);
    click('[data-metric="needs"]');
    expect(value('q')).toBe('');
    expect(rows()).toHaveLength(1);
    expect(find('#count').textContent).toBe('1 pull request');
});

test('numeric, text and missing-value sorts apply to all rows before pagination', () => {
    const pulls = Array.from({length: 27}, (_, i) => pull(i + 1, {is_bot: false, updated_at: date(10)}));
    start({'Org/demo': cache(...pulls)});
    expect(rows()).toHaveLength(25);
    click('#next');
    expect(rows()).toHaveLength(2);
    click('#prev');
    const sort = label => find(`[title="Sort by ${label}"]`);
    sort('#').focus();
    sort('#').click();
    expect(document.activeElement).toBe(sort('#'));
    expect(cell('number').textContent).toBe('#27');
    sort('#').click();
    expect(cell('number').textContent).toBe('#1');
    expect(sort('#').parentElement.getAttribute('aria-sort')).toBe('ascending');
    sort('Pull request').click();
    expect(cell('number', 1).textContent).toBe('#2');
    click('#next');
    change('account', 'Person');
    expect(cell('number').textContent).toBe('#1');
    expect(compare(null, null, 1)).toBe(0);
    expect(compare(null, 1, -1)).toBe(1);
    expect(compare(1, null, 1)).toBe(-1);
    expect(duration(-1)).toBe('—');
    expect(duration(60000)).toBe('1 min');
    expect(duration(3600000)).toBe('1.0 h');
});

test('handles unavailable, stale and legacy snapshots without claiming zero contributions or passing CI', () => {
    const data = {
        'Org/demo': cache(pull(1), pull(2, {author: null, author_id: null, is_bot: null, check_state: null, updated_at: null})),
        'Other/demo': null,
        demo: {collected_at: 'bad', pull_requests: [pull(3, {author_id: 'C'})]},
        'Old/name': {...cache(), collected_at: date(10), history_checkpoint: null},
    };
    start(data, {...metadata, registry_fresh: false, organization_status: [{name: 'Old', status: 'stale'}]}, {
        'Org/demo': {...merges({A: 30}), collected_at: date(10)}, 'Other/demo': null, demo: merges({}),
    });
    expect(find('summary').textContent).toContain('8 notices');
    expect(cell('orgMerges').textContent).toBe('—');
    expect(cell('repoMerges').textContent).toBe('30');
    change('account', 'Unknown');
    expect(cell('repoMerges').textContent).toBe('—');
    expect(cell('ci').textContent).toBe('Unknown');
    expect(cell('updated').textContent).toBe('—');
    click('#reset');
    change('repo', 'Other/demo');
    expect(find('#unavailable').hidden).toBe(false);
    expect(find('#totals').hidden).toBe(true);
    change('repo', 'demo');
    expect(cell('number').firstChild.href).toBe('https://github.com/LizardByte/demo/pull/3');
    expect(cell('repoMerges').textContent).toBe('0');
    change('repo', '');
    click('[data-view="repos"]');
    expect(rows()).toHaveLength(3);
});

test('a missing snapshot blocks the cross-org count even for an otherwise healthy registry', () => {
    start(datasets, metadata, {...historyData, 'Org/missing': null});
    expect(cell('orgMerges').textContent).toBe('—');
    expect(cell('repoMerges').textContent).toBe('25');
});

test('unavailable organization and unrecognized author ID give honest counts', () => {
    start({'Org/demo': cache(pull(1, {author_id: 'new'}))}, {...metadata, organization_status: [{name: 'Org', status:'unavailable'}]});
    expect(cell('orgMerges').textContent).toBe('—');
    expect(cell('repoMerges').textContent).toBe('0');
});

test('new authors get zero when the history is complete', () => {
    start({'Org/demo': cache(pull(1, {author_id: 'new'}))});
    expect(cell('orgMerges').textContent).toBe('0');
});

test('without any snapshots the page never shows an empty backlog as a real zero', () => {
    start({'Org/demo': null});
    expect(find('#loading').textContent).toContain('No pull request snapshots');
    expect(find('#report').hidden).toBe(true);
});

test('loads the dashboard JSON from the configured base path and handles failed requests', async () => {
    find('#metrics').dataset.source = '/dashboard/assets/data/';
    global.fetch = jest.fn().mockResolvedValueOnce({ok: false});
    await loadReport();
    expect(find('#loading').textContent).toContain('Unable to load');
    const files = {'metadata.json': metadata, 'pr_metrics.json': datasets, 'pr_authors.json': historyData};
    global.fetch = jest.fn(async url => ({ok: true, json: () => files[url.split('/').pop()]}));
    await loadReport();
    expect(fetch).toHaveBeenCalledWith('/dashboard/assets/data/pr_metrics.json');
    expect(find('#report').hidden).toBe(false);
    expect(rows()).toHaveLength(7);
});
