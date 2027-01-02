'use strict';

const fs = require('node:fs');
const path = require('node:path');
const schema = require('../gh-pages-template/assets/air.schema.json');
const validation = require('../gh-pages-template/assets/js/air-report');
const { validRegistry, validReport, matchesField } = validation;
const { initialize, loadAir } = require('../gh-pages-template/assets/js/air');

const head = 'a'.repeat(40);
const oldHead = 'b'.repeat(40);
const evidence = 'https://github.com/example/widgets/pull/42#issuecomment-123';
const now = '2026-07-10T16:00:00Z';
const earlier = '2026-07-09T15:00:00Z';

function report(records = [], id = 'windows', when = now) {
    return {
        schemaVersion: 1,
        machine: { id, name: id === 'windows' ? 'Windows' : 'Mac mini' },
        reportedAt: when,
        githubCheckedAt: when,
        records,
    };
}

function checks(state = 'Passing', failed = 0) {
    const counts = { passed: 6, failed, pending: 0, cancelled: 0, skipped: 2, neutral: 0, stale: 0 };
    const details = Array.from({ length: failed }, (_, i) => ({
        status: 'failed',
        name: 'Linux / AppImage-x86_64',
        url: i ? null : evidence,
        step: i ? null : 'Build package',
    }));
    return { state, total: 8 + failed, counts, details, attribution: null, assessment: null, gap: null };
}

function request(outcome) {
    const reply = outcome ? { outcome, summary: 'Tested the installer', url: evidence } : null;
    return { request: 'Sent', url: evidence, reply };
}

function record(n, { issue, pr, ...fields } = {}) {
    const repository = 'example/widgets';
    return {
        issue: {
            repository,
            number: n,
            title: 'Issue ' + n,
            author: 'reporter',
            state: 'open',
            yours: false,
            ...issue,
        },
        pullRequest: {
            repository,
            number: n + 100,
            title: 'Change ' + n,
            base: 'master',
            head,
            draft: false,
            merge: 'Clean',
            reviewDecision: 'REVIEW_REQUIRED',
            state: 'open',
            ...pr,
        },
        intent: 'Fixes',
        ci: checks(),
        testing: { request: 'Not sent', url: null, reply: null },
        maintainer: null,
        review: { head, stage: 'first', source: null },
        onHold: false,
        priority: 9,
        nextStep: null,
        ...fields,
    };
}

function archived(n, state) {
    const item = record(n, { pr: { state, merge: null }, issue: { state: 'closed' }, testing: null, ci: null });
    delete item.review;
    if (!state) {
        item.pullRequest = null;
        item.issue.state = 'open';
        item.intent = null;
    }
    return item;
}

const addressed = { head, stage: 'addressed', source: evidence, addressedBy: evidence, feedbackHead: oldHead };
const feedback = { status: 'Open', request: 'Cover the regression', url: evidence };

const html = fs
    .readFileSync(path.join(__dirname, '../gh-pages-template/air.html'), 'utf8')
    .split('---')[2]
    .replace("{{ '/pr-metrics/' | relative_url }}", '/preview/pr-metrics/')
    .replace("{{ '/assets/air.schema.json' | relative_url }}", '/preview/assets/air.schema.json');
const get = (selector) => document.querySelector(selector);
const all = (selector) => Array.from(document.querySelectorAll(selector));
const click = (selector) => get(selector).click();
const text = (selector) => get(selector).textContent;
const tab = (name) => click('[data-v="' + name + '"]');
const sort = (name) => click('[data-sort="' + name + '"] button');
const rows = () => all('.record');
const slug = () => rows().map((row) => row.querySelector('.slug').textContent);
const menu = (id) => Array.from(get('#' + id).options, (option) => option.value);
const cell = (n, column) =>
    rows().find((r) => r.querySelector('.slug').textContent === 'widgets#' + n).cells[column - 1].textContent;

function select(id, value) {
    const el = get('#' + id);
    el.value = value;
    expect(el.value).toBe(value);
    el.dispatchEvent(new Event(id === 'q' ? 'input' : 'change'));
}

function show(...sources) {
    initialize(get('#resolver'), sources);
}

beforeEach(() => {
    document.body.innerHTML = html;
    Object.assign(global, validation);
    Element.prototype.scrollIntoView = jest.fn();
    localStorage.clear();
});

afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    delete global.fetch;
    delete global.validReport;
    delete global.validRegistry;
    delete Element.prototype.scrollIntoView;
});

describe('worker contract', () => {
    test('validates proposed files before publication using the worker command', () => {
        const { spawnSync } = require('node:child_process');
        const script = path.join(__dirname, '../scripts/validate-air.js');
        function validate(id, data) {
            return spawnSync(process.execPath, [script, id], { input: JSON.stringify(data) }).status;
        }
        expect(validate('--registry', { schemaVersion: 1, workers: ['windows'] })).toBe(0);
        expect(validate('windows', report([record(1)]))).toBe(0);
        expect(validate('mac-mini', report([record(1)]))).toBe(1);
    });

    test('only accepts a versioned list of distinct safe worker IDs', () => {
        expect(validRegistry({ schemaVersion: 1, workers: ['windows', 'mac-mini', 'linux-2'] })).toBe(true);
        for (const workers of [['a', 'a'], [1], ['../repo'], ['a.json'], null]) {
            expect(validRegistry({ schemaVersion: 1, workers })).toBe(false);
        }
        expect(validRegistry({ schemaVersion: 2, workers: [] })).toBe(false);
        expect(matchesField('value', { type: 'unsupported' })).toBe(false);
    });

    test('verifies worker identity, closed records and the shape of public fields', () => {
        const data = report([
            record(1),
            archived(2, 'merged'),
            archived(3),
            record(4, { testing: request('Negative'), ci: checks('Failing', 1) }),
        ]);
        const valid = (d) => validReport(d, 'windows', schema);
        expect(valid(data)).toBe(true);
        expect(validReport(data, 'mac-mini', schema)).toBe(false);
        for (const edit of [
            { schemaVersion: 2 },
            { records: {} },
            { machine: null },
            { machine: [] },
            { machine: {} },
            { reportedAt: 'July 10' },
            { githubCheckedAt: '2026-40-40T00:00:00Z' },
            { localPath: 'private' },
        ]) {
            expect(valid({ ...data, ...edit })).toBe(false);
        }
    });

    test('rejects inconsistent checks, unsafe evidence links and mismatched stages', () => {
        const failed = checks('Failing', 1);
        const missing = archived(1);
        const invalid = [
            { ...missing, testing: request() },
            record(1, { intent: null }),
            record(1, { issue: { title: '' } }),
            record(1, { issue: { title: 2 } }),
            record(1, { issue: { number: -1 } }),
            record(1, { onHold: 'false' }),
            record(1, { pr: { merge: null } }),
            record(1, { ci: null }),
            record(1, { testing: null }),
            record(1, { testing: { ...request(), url: 'https://github.com.example.org/' } }),
            record(1, { testing: { ...request(), url: null } }),
            record(1, { testing: { ...request('Mixed'), request: 'Not sent', url: null } }),
            ...[
                { ...failed, total: 0 },
                { ...failed, details: [] },
                { ...failed, state: 'Pending' },
                { ...failed, state: 'Passing' },
                { ...checks(), gap: 'Missing analysis' },
                checks('Failing'),
                { ...checks(), counts: { ...checks().counts, passed: 0, skipped: 8 } },
            ].map((ci) => record(1, { ci })),
        ];
        for (const item of invalid) expect(validReport(report([item]), 'windows', schema)).toBe(false);
    });
});

describe('public data loading', () => {
    const registry = { schemaVersion: 1, workers: ['windows', 'mac-mini'] };
    let files;
    beforeEach(() => {
        jest.useFakeTimers().setSystemTime(new Date(now));
        files = {
            'workers.json': registry,
            'air.schema.json': schema,
            'windows.json': report([record(1)]),
            'mac-mini.json': report([record(2)], 'mac-mini'),
        };
        global.fetch = jest.fn(async (url, { credentials }) => {
            expect(credentials).toBe('omit');
            const file = files[url.split('/').at(-1)];
            return { ok: !!file, status: file ? 200 : 404, json: async () => file };
        });
    });

    test('waits for the registry on a new installation and reports missing schema', async () => {
        files['workers.json'] = null;
        await loadAir();
        expect(text('#air-status')).toContain('Waiting');
        expect(get('#air-report').hidden).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
        files['workers.json'] = registry;
        files['air.schema.json'] = null;
        await loadAir();
        expect(text('#air-status')).toContain('schema');
    });

    test('reads the registry and independent, credential-free reports at page load', async () => {
        await loadAir();
        expect(get('#air-status').hidden).toBe(true);
        expect(get('#air-report').hidden).toBe(false);
        expect(rows()).toHaveLength(2);
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            'https://raw.githubusercontent.com/LizardByte/dashboard/refs/heads/air-data/workers.json',
            '/preview/assets/air.schema.json',
            ...registry.workers.map(
                (id) =>
                    'https://raw.githubusercontent.com/LizardByte/dashboard/refs/heads/air-data/workers/' +
                    id +
                    '.json',
            ),
        ]);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('stale timestamps and one invalid report do not hide usable data', async () => {
        files['windows.json'].githubCheckedAt = earlier;
        files['mac-mini.json'].machine.id = 'windows';
        await loadAir();
        expect(text('#air-status')).toMatch(/Windows .*two hours.*mac-mini .*No valid/);
        expect(slug()).toEqual(['widgets#1']);
    });

    test('preserves valid reports through HTTP failures, malformed data and older CDN results', async () => {
        await loadAir();
        document.body.innerHTML = html;
        files['workers.json'] = null;
        files['windows.json'] = report([], 'windows', earlier);
        files['mac-mini.json'].records = [{}];
        await loadAir();
        expect(rows()).toHaveLength(2);
        expect(text('#air-status')).toMatch(/Worker registry .*cached.*windows .*newer.*mac-mini .*cached/);
    });

    test('continues with disabled storage and aborts stalled feeds', async () => {
        jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('disabled');
        });
        jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('quota');
        });
        const normal = fetch.getMockImplementation();
        fetch.mockImplementation((url, opts) =>
            url.endsWith('mac-mini.json')
                ? new Promise((_, reject) => opts.signal.addEventListener('abort', reject))
                : normal(url, opts),
        );
        const result = loadAir();
        await jest.advanceTimersByTimeAsync(15000);
        await result;
        expect(slug()).toEqual(['widgets#1']);
        expect(text('#air-status')).toContain('mac-mini');
    });

    test('validates the cache and never presents missing feeds as an empty work queue', async () => {
        localStorage.setItem('dashboard:air:v1:workers/windows.json', '{}');
        delete files['windows.json'];
        delete files['mac-mini.json'];
        await loadAir();
        expect(get('#air-report').hidden).toBe(true);
        expect(text('#air-status')).toMatch(/windows .*mac-mini/);
    });
});

describe('workflow and priority', () => {
    test('breaks ties between unassigned issues and sorts requests by their displayed label', () => {
        show(
            report([
                archived(1),
                archived(2),
                record(3, { maintainer: feedback }),
                record(4, { ci: { ...checks(), assessment: 'No known failures' } }),
            ]),
        );
        sort('bot');
        expect(text('table')).toContain('Unverified');
        expect(slug().slice(-2)).toEqual(['widgets#2', 'widgets#1']);
        sort('review');
        expect(slug().slice(0, 2)).toEqual(['widgets#4', 'widgets#3']);
    });

    test('takes the newest report per issue and PR pair, including cross-repository links', () => {
        show(
            report([record(2), record(1)], 'mac-mini', earlier),
            report([
                record(1, {
                    issue: { repository: 'example/requests', title: 'A & B <test>' },
                    pr: { title: 'Update "A"' },
                }),
                record(2, { intent: 'Refs', pr: { title: 'Improved' } }),
                record(2, { pr: { title: 'Duplicate' } }),
            ]),
        );
        expect(rows()).toHaveLength(3);
        expect(text('#stamp')).toContain(' / GitHub ');
        expect(text('#totals')).toContain('3 issues tracked');
        expect(cell(2, 4)).toContain('Improved');
        select('repo', 'example/requests');
        const links = all('.record .identity');
        expect(links.map((a) => a.href)).toEqual([
            'https://github.com/example/requests/issues/1',
            'https://github.com/example/widgets/pull/101',
        ]);
        expect(text('.record')).toContain('A & B <test>');
        expect(get('.record test')).toBeNull();
        expect(get('.metric').getAttribute('href')).toBe(
            'http://localhost/preview/pr-metrics/?repo=example%2Fwidgets&q=%23101&state=all&days=365',
        );
    });

    test('keeps reviewer and tester waits independent and uses the comparison states in the rows', () => {
        show(
            report([
                record(1, { testing: request() }),
                record(2, { testing: request('Confirmed') }),
                record(3, { issue: { yours: true }, priorityEvents: { checks: earlier } }),
                record(4, { maintainer: { ...feedback, status: 'Decision needed' } }),
                record(5, { testing: request(), review: addressed, pr: { reviewDecision: 'CHANGES_REQUESTED' } }),
                record(6, { testing: request('Negative'), nextStep: 'Reproduce failure' }),
                record(7, { onHold: true }),
                record(8, { review: { ...addressed, summary: 'Handled' }, prioritySince: earlier }),
                record(9, { needsMaintainerDecision: true }),
            ]),
        );
        expect(slug().slice(0, 4)).toEqual(['widgets#8', 'widgets#5', 'widgets#2', 'widgets#3']);
        expect(cell(1, 12)).toBe('Waiting for maintainer review and tester feedback.');
        expect(cell(5, 12)).toBe('Waiting for maintainer re-review and tester feedback.');
        expect(cell(8, 12)).toBe('Waiting for maintainer re-review.');
        expect(cell(2, 12)).toBe('Waiting for maintainer review.');
        expect(cell(7, 12)).toBe('On hold.');
        click('#compare');
        expect(get('#priorities').hidden).toBe(false);
        for (const [i, list] of all('#priority-lists ol').entries()) {
            const states = Array.from(list.children);
            for (const state of states) {
                const name = state.querySelector('.state-name').textContent;
                const level = state.querySelector('.state-level').textContent;
                const members = rows().filter((row) => row.cells[i].textContent === level + name);
                expect(members.length).toBe(Number(state.querySelector('b').textContent));
            }
        }
        click('#compare');
        expect(get('#compare').getAttribute('aria-expanded')).toBe('false');
        select('filter', 'Awaiting maintainer review');
        expect(text('#result')).toContain('2 also waiting for testers');
        select('filter', 'Review and tester feedback');
        expect(slug()).toEqual(['widgets#5', 'widgets#1']);
        tab('For your review');
        expect(slug()).toEqual(['widgets#2', 'widgets#3', 'widgets#6']);
        expect(text('#result')).toContain('3 passing and clean');
        expect(cell(6, 12)).toEqual('Reproduce failure');
        expect(text('table')).not.toContain('Your issue');
    });

    test('requires current evidence for re-review and defers review when checks fail', () => {
        const unknown = { head, stage: 'unverified', source: evidence };
        show(
            report([
                record(1, { review: { ...addressed, head: oldHead } }),
                record(2, {
                    review: { ...addressed, feedbackHead: head },
                    pr: { reviewDecision: 'CHANGES_REQUESTED' },
                }),
                record(3, { review: addressed, ci: checks('Failing', 1) }),
                record(4, { review: unknown }),
                record(5, { review: { ...unknown, summary: 'Check old request' } }),
                record(6, { review: null, pr: { reviewDecision: null } }),
                record(7, { review: { ...unknown, source: null } }),
                record(8, { pr: { reviewDecision: 'APPROVED' } }),
                record(9, { pr: { reviewDecision: 'APPROVED' }, testing: request() }),
                record(10, { pr: { draft: true } }),
                record(11, { pr: { merge: 'Unknown' } }),
                record(12, { testing: request('Partial'), ci: checks('Incomplete') }),
            ]),
        );
        sort('review');
        expect(cell(1, 11)).toBe('Unknown');
        expect(cell(2, 12)).toBe('Address requested changes.');
        expect(cell(3, 11)).toContain('Re-review deferred');
        expect(cell(3, 12)).toBe('Investigate failed checks.');
        expect(cell(4, 11)).toContain('Check feedback');
        expect(cell(6, 12)).toBe('Verify maintainer feedback.');
        expect(cell(8, 12)).toBe('Check merge readiness.');
        expect(cell(9, 12)).toBe('Waiting for tester feedback.');
        expect(cell(10, 12)).toBe('Finish the draft.');
        expect(cell(11, 12)).toContain('Verify merge status');
        expect(cell(12, 11)).toBe('Not reviewed');
        tab('Maintainer feedback');
        expect(slug()).toEqual(['widgets#2']);
    });

    test('orders maintainer requests, conflicts and blocked feedback by bot priority', () => {
        show(
            report([
                record(1, { maintainer: feedback, priority: 2 }),
                record(2, { pr: { merge: 'Conflict' } }),
                record(3, { maintainer: { ...feedback, status: 'Blocked' } }),
                record(4, { maintainer: feedback, priority: 1 }),
                record(5, { ci: checks('Failing', 1) }),
                record(6, { issue: { yours: true }, ci: checks('Pending') }),
                record(7, { onHold: true }),
                record(8),
                record(9),
                archived(10),
                record(11, { issue: { yours: true } }),
            ]),
        );
        sort('bot');
        expect(slug()).toEqual([4, 1, 2, 3, 11, 6, 5, 9, 8, 7, 10].map((n) => 'widgets#' + n));
        expect(cell(1, 12)).toBe(feedback.request);
        expect(cell(2, 12)).toBe('Resolve the merge conflict.');
        expect(cell(10, 12)).toBe('No PR yet.');
        sort('bot');
        expect(slug().slice(-2)).toEqual(['widgets#4', 'widgets#1']);
    });

    test('uses the longest valid wait first, ignoring future timestamps', () => {
        show(
            report([
                record(1),
                record(2, { prioritySince: now }),
                record(3, {
                    prioritySince: '2030-01-01T00:00:00Z',
                    priorityEvents: { request: earlier, checks: '2030-01-01T00:00:00Z' },
                }),
            ]),
        );
        expect(slug()).toEqual(['widgets#3', 'widgets#2', 'widgets#1']);
        expect(text('.extra')).toContain('Wait estimated');
        expect(text('table')).toContain('Waiting since');
    });
});

describe('table controls and evidence', () => {
    test('keeps outstanding issue work visible after a partial merge without reopening PR stages', () => {
        const partial = (n) => {
            const r = archived(n, 'merged');
            r.issue.state = 'open';
            r.intent = 'Refs';
            r.nextStep = 'Investigate the remaining crash.';
            return r;
        };
        const resolved = partial(2);
        resolved.issue.state = 'closed';
        const covered = partial(3);
        covered.nextStep = null;
        const full = partial(4);
        full.intent = 'Fixes';
        const unmerged = partial(5);
        unmerged.pullRequest.state = 'closed';
        const decision = partial(6);
        decision.needsMaintainerDecision = true;
        decision.nextStep = 'Review for closure.';
        const data = report([partial(1), resolved, covered, full, unmerged, decision, record(7)]);
        expect(validReport(data, 'windows', schema)).toBe(true);
        show(data);
        expect(slug()).toEqual(['widgets#6', 'widgets#7', 'widgets#1']);
        expect(cell(1, 2)).toContain('Follow-up');
        expect(cell(1, 7)).toContain('Merged');
        expect(cell(1, 12)).toBe('Investigate the remaining crash.');
        expect(cell(6, 1)).toContain('Decision');
        expect(text('#totals')).toContain('1 open PR');
        tab('Issue follow-up');
        expect(slug()).toEqual(['widgets#6', 'widgets#1']);
        tab('For your review');
        expect(rows()).toHaveLength(0);
        tab('All issues');
        expect(cell(2, 12)).toBe('Merged.');
        expect(cell(3, 12)).toBe('Merged.');
        expect(cell(5, 12)).toBe('Closed without merging.');
    });

    test('sorts every heading both ways, preserves empty values at the end, and restores the default', () => {
        show(
            report([
                record(1, { intent: 'Refs', testing: request('Confirmed') }),
                record(2, { intent: 'Unclear', testing: request() }),
                record(3, { pr: { merge: 'Conflict' } }),
                record(4, { ci: checks('Failing', 2) }),
                record(5, { ci: checks('Failing', 1) }),
                archived(6),
                archived(7, 'merged'),
                archived(8, 'closed'),
            ]),
        );
        tab('All issues');
        expect(slug().slice(-2)).toEqual(['widgets#8', 'widgets#7']);
        expect(cell(7, 12)).toBe('Merged.');
        expect(cell(8, 12)).toBe('Closed without merging.');
        get('table').getBoundingClientRect = () => ({ top: -2 });
        for (const th of all('th')) {
            const name = th.dataset.sort;
            sort(name);
            if (name === 'pr') expect(slug().at(-1)).toBe('widgets#6');
            if (name === 'ci') expect(slug().slice(0, 2)).toEqual(['widgets#4', 'widgets#5']);
            if (name === 'merge') expect(slug()[0]).toBe('widgets#3');
            if (name === 'issue') expect(slug()[0]).toBe('widgets#8');
            const order = th.getAttribute('aria-sort');
            sort(name);
            expect(th.getAttribute('aria-sort')).not.toBe(order);
            expect(all('[aria-sort]')).toHaveLength(1);
        }
        expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
        click('#restore-priority');
        expect(get('[aria-sort="ascending"]').dataset.sort).toBe('maintainer');
        expect(get('#restore-priority').hidden).toBe(true);
    });

    test('scopes menus to the tab, search and all other filters', () => {
        const closed = archived(5, 'closed');
        closed.issue.repository = 'example/old';
        show(
            report([record(1, { intent: 'Refs' }), closed]),
            report(
                [record(2, { pr: { repository: 'example/other' }, intent: 'Closes', testing: request('Mixed') })],
                'mac-mini',
            ),
        );
        expect(menu('repo')).toEqual(['', 'example/other', 'example/widgets']);
        expect(menu('host')).toEqual(['', 'Mac mini', 'Windows']);
        select('host', 'Windows');
        expect(menu('repo')).toEqual(['', 'example/widgets']);
        expect(menu('filter')).not.toContain('Tester replied');
        select('filter', 'References only');
        expect(menu('host')).toEqual(['', 'Windows']);
        tab('For your review');
        expect(slug()).toEqual(['widgets#2']);
        select('repo', 'example/other');
        tab('Active');
        expect(get('#repo').value).toBe('example/other');
        select('q', 'no such title');
        expect(text('.empty')).toContain('No matches');
        tab('All issues');
        expect(get('#repo').value).toBe('example/other');
        click('#reset');
        tab('All issues');
        expect(menu('repo')).toContain('example/old');
        select('q', 'installer #102');
        expect(slug()).toEqual(['widgets#2']);
        click('#views');
        expect(slug()).toEqual(['widgets#2']);
    });

    test('shows failed jobs first, supporting evidence, unverified causes and escaped text', () => {
        const ci = checks('Failing', 2);
        ci.details.unshift({ status: 'pending', name: '<script>test</script>', url: null, step: null });
        ci.total++;
        ci.counts.pending = 1;
        ci.assessment = 'External outage';
        ci.attribution = 'Likely external';
        ci.gap = 'Missing analysis';
        show(
            report([
                record(1, { ci }),
                record(2, {
                    ci: { ...checks('Failing', 1), attribution: 'Unverified' },
                    maintainer: { ...feedback, url: 'javascript:void(0)' },
                }),
            ]),
        );
        expect(text('table')).toContain('Cause unknown');
        expect(get('a[href^="javascript:"]')).toBeNull();
        select('filter', 'External CI');
        expect(text('.check')).toContain('2 of 11 failed');
        expect(text('.check')).toContain('x64 AppImage +1');
        get('.identity').addEventListener('click', (e) => e.preventDefault());
        click('.identity');
        expect(get('.extra').hidden).toBe(true);
        click('.check');
        expect(get('.extra').hidden).toBe(false);
        expect(get('.expand').getAttribute('aria-expanded')).toBe('true');
        expect(text('.job')).toBe('failed');
        expect(text('.extra')).toContain('External outage');
        expect(text('.extra')).toContain('Build package');
        expect(text('.extra')).toContain('<script>test</script>');
        expect(get('.extra script')).toBeNull();
        click('.expand');
        expect(get('.extra').hidden).toBe(true);
    });

    test('paginates after filtering and resets to the first page', () => {
        show(report(Array.from({ length: 16 }, (_, i) => record(i + 1))));
        expect(rows()).toHaveLength(15);
        click('#next');
        expect(rows()).toHaveLength(1);
        expect(get('#next').disabled).toBe(true);
        click('#prev');
        expect(text('#page')).toBe('Page 1 of 2');
        click('#next');
        select('q', 'Issue 16');
        expect(text('#page')).toBe('Page 1 of 1');
    });
});
