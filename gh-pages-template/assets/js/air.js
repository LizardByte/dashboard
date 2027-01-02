'use strict';
/* global validRegistry, validReport */

const AIR_FEED = 'https://raw.githubusercontent.com/LizardByte/dashboard/refs/heads/air-data/';
const STALE_AFTER = 2 * 60 * 60 * 1000;

async function readJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const response = await fetch(url, { credentials: 'omit', signal: controller.signal });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return await response.json();
    } finally {
        clearTimeout(timer);
    }
}

function cachedReport(key, valid) {
    try {
        const data = JSON.parse(localStorage.getItem(key));
        if (valid(data)) return data;
    } catch {
        // Storage can be disabled, or contain a truncated entry.
    }
    return null;
}

// Revalidate cached data too. A malformed report, CDN lag or one offline
// machine must not hide newer observations or prevent other reports loading.
async function loadFeed(path, valid) {
    const key = 'dashboard:air:v1:' + path;
    const cached = cachedReport(key, valid);
    try {
        const data = await readJson(AIR_FEED + path);
        if (!valid(data)) throw new Error('Invalid report');
        if (cached && Date.parse(data.reportedAt) < Date.parse(cached.reportedAt)) {
            return { data: cached, warning: 'Using a newer cached report.' };
        }
        try {
            localStorage.setItem(key, JSON.stringify(data));
        } catch {
            // A full or unavailable cache does not affect this page load.
        }
        return { data };
    } catch {
        return { data: cached, warning: cached ? 'Showing cached data.' : 'No valid report available.' };
    }
}

async function reportsFor(ids, schema) {
    return Promise.all(
        ids.map(async (id) => {
            const { data, warning } = await loadFeed('workers/' + id + '.json', (d) => validReport(d, id, schema));
            const warnings = [];
            if (warning) warnings.push(id + ' · ' + warning);
            if (
                data &&
                Math.min(Date.parse(data.reportedAt), Date.parse(data.githubCheckedAt)) < Date.now() - STALE_AFTER
            ) {
                warnings.push(data.machine.name + ' · Data is over two hours old.');
            }
            return { data, warnings };
        }),
    );
}

async function loadAir() {
    const root = document.getElementById('resolver');
    const status = root.querySelector('#air-status');
    const registry = await loadFeed('workers.json', validRegistry);
    if (!registry.data?.workers.length) {
        status.textContent = 'No AIR reports available yet. Waiting for the worker registry.';
        return;
    }

    let schema;
    try {
        schema = await readJson(root.dataset.schema);
    } catch {
        status.textContent = 'Unable to load the AIR report schema. Reload to try again.';
        return;
    }
    const reports = await reportsFor(registry.data.workers, schema);
    const notices = reports.flatMap((report) => report.warnings);
    if (registry.warning) notices.unshift('Worker registry · ' + registry.warning);
    status.textContent = notices.join(' ');
    status.hidden = !notices.length;
    const sources = reports.map((report) => report.data).filter(Boolean);
    if (sources.length) {
        initialize(root, sources);
        root.querySelector('#air-report').hidden = false;
    }
}

const esc = (v) =>
    String(v).replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
const svg = (path) =>
    '<svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true"><path d="' +
    path +
    '"/></svg>';
const icon = {
    check: svg('m5 12 4.5 4.5L19 7'),
    down: svg('m6 9 6 6 6-6'),
    chart: svg('M4 20h16M6 16v-5m6 5V4m6 12V8'),
    clock: svg('M12 6v6l3 2 M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0'),
    arrow: svg('M6 18 18 6 M6 6h12v12'),
};
function ext(url, label, style = '', hint = '') {
    const allowed = /^https:\/\/(?:github\.com|app\.lizardbyte\.dev|sonarcloud\.io|app\.codecov\.io)\/[^\s<>"\\]*$/;
    if (!allowed.test(url)) return label;
    const description = hint ? ' aria-label="' + esc(hint) + '"' : '';
    return (
        '<a target="_blank" rel="noopener noreferrer" class="' +
        style +
        '" href="' +
        esc(url) +
        '"' +
        description +
        '>' +
        label +
        '</a>'
    );
}
const url = (item, kind = 'pull') => 'https://github.com/' + item.repository + '/' + kind + '/' + item.number;
const key = (x) => (x ? x.repository + '#' + x.number : '');
const short = (x) => key(x).split('/').at(-1);
function metrics(p) {
    const link = new URL(document.getElementById('air-metrics').href);
    link.search = new URLSearchParams({ repo: p.repository, q: '#' + p.number, state: 'all', days: 365 });
    return (
        '<a class="metric" href="' +
        esc(link.href) +
        '" aria-label="PR Metrics for ' +
        esc(key(p)) +
        '">' +
        icon.chart +
        ' PR Metrics</a>'
    );
}
const stamp = (s, opts) =>
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', ...opts }).format(new Date(s));
const time = (s) => stamp(s, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const date = (s) => stamp(s, { month: 'short', day: 'numeric', year: 'numeric' });

function combineReports(sources) {
    const byPair = new Map();
    for (const s of sources) {
        for (const r of s.records) {
            const id = key(r.issue) + '|' + key(r.pullRequest);
            const prev = byPair.get(id);
            if (!prev || Date.parse(s.reportedAt) > Date.parse(prev.reported)) {
                byPair.set(id, { ...r, host: s.machine.name, checked: s.githubCheckedAt, reported: s.reportedAt });
            }
        }
    }

    return Array.from(byPair.values());
}

const repo = (r) => (r.pullRequest || r.issue).repository;
const isOpen = (r) => r.pullRequest?.state === 'open';
// Workers clear the predecessor's next step when a successor takes over.
const issueFollowUp = (r) =>
    r.issue.state === 'open' && r.intent === 'Refs' && r.pullRequest?.state === 'merged' && !!r.nextStep;
const active = (r) => !r.pullRequest || isOpen(r) || issueFollowUp(r);
const review = (r) => isOpen(r) && (r.issue.yours || !!r.testing?.reply);
const green = (r) =>
    isOpen(r) && r.ci?.state === 'Passing' && r.pullRequest.merge === 'Clean' && !r.onHold && !r.pullRequest.draft;
// The reviewer and the tester can respond independently. Keep evidence tied to the reviewed head.
const testerPending = (r) => isOpen(r) && r.testing?.request === 'Sent' && !r.testing.reply;
function reviewStage(r) {
    const p = r.pullRequest,
        h = r.review;
    if (!isOpen(r)) return '';
    if (r.maintainer) return 'feedback';
    if (p.reviewDecision === 'APPROVED') return 'approved';
    // An older change request can remain the formal decision while its fix awaits review.
    const addressed = h?.stage === 'addressed' && h.head === p.head && h.source && h.addressedBy;
    if (p.reviewDecision === 'CHANGES_REQUESTED' && !(addressed && h.feedbackHead && h.feedbackHead !== p.head))
        return 'changes';
    if (!h || h.head !== p.head) return 'unknown';
    if (addressed) return 'addressed';
    if (h.stage === 'first' && !h.source && p.reviewDecision === 'REVIEW_REQUIRED') return 'first';
    return 'unverified';
}
const waiting = (r) => green(r) && !r.nextStep && ['first', 'addressed'].includes(reviewStage(r));
const both = (r) => waiting(r) && testerPending(r);
function nextStep(r) {
    const p = r.pullRequest;
    if (!p) return r.nextStep || 'No PR yet.';
    if (!isOpen(r) && !issueFollowUp(r)) return p.state === 'merged' ? 'Merged.' : 'Closed without merging.';
    if (r.nextStep) return r.nextStep;
    if (r.onHold) return 'On hold.';
    if (r.maintainer) return r.maintainer.request;
    if (p.merge === 'Conflict') return 'Resolve the merge conflict.';
    if (p.draft) return 'Finish the draft.';
    if (reviewStage(r) === 'changes') return 'Address requested changes.';
    if (r.ci?.state === 'Failing') return 'Investigate failed checks.';
    if (!green(r)) return 'Verify merge status and outstanding checks.';
    return reviewStep(r);
}

function reviewStep(r) {
    if (waiting(r)) {
        const what = reviewStage(r) === 'addressed' ? 'maintainer re-review' : 'maintainer review';
        return 'Waiting for ' + what + (testerPending(r) ? ' and tester feedback' : '') + '.';
    }
    if (reviewStage(r) === 'approved')
        return testerPending(r) ? 'Waiting for tester feedback.' : 'Check merge readiness.';
    return 'Verify maintainer feedback.';
}
const views = {
    Active: active,
    'For your review': review,
    'Issue follow-up': issueFollowUp,
    'Maintainer feedback': (r) => isOpen(r) && (!!r.maintainer || reviewStage(r) === 'changes'),
    'Failed CI': (r) => isOpen(r) && r.ci?.state === 'Failing',
    Conflicts: (r) => isOpen(r) && r.pullRequest.merge === 'Conflict',
    'All issues': () => true,
};
const filters = {
    'Any status': () => true,
    'Awaiting maintainer review': waiting,
    'Awaiting first review': (r) => waiting(r) && reviewStage(r) === 'first',
    'Awaiting re-review': (r) => waiting(r) && reviewStage(r) === 'addressed',
    'Review and tester feedback': both,
    'Feedback addressed': (r) => reviewStage(r) === 'addressed',
    'Fixes / closes / resolves': (r) => ['Fixes', 'Closes', 'Resolves'].includes(r.intent),
    'References only': (r) => r.intent === 'Refs',
    'Passing and clean': green,
    'Tester replied': (r) => !!r.testing?.reply,
    'Filed by you': (r) => r.issue.yours,
    'Awaiting reply': (r) => r.testing?.request === 'Sent' && !r.testing.reply,
    'Request not sent': (r) => r.testing?.request === 'Not sent',
    'No test needed': (r) => r.testing?.request === 'Not applicable',
    'Open feedback': (r) => r.maintainer?.status === 'Open',
    'CI incomplete': (r) => ['Incomplete', 'Unknown', 'Pending'].includes(r.ci?.state),
    'PR-related CI': (r) => ['PR-related', 'Likely PR-related'].includes(r.ci?.attribution),
    'External CI': (r) => ['External', 'Likely external', 'Likely unrelated'].includes(r.ci?.attribution),
    'Uncertain CI cause': (r) => ['Mixed evidence', 'Unverified'].includes(r.ci?.attribution),
    'On hold': (r) => r.onHold,
    Draft: (r) => isOpen(r) && r.pullRequest.draft,
    'No PR yet': (r) => !r.pullRequest,
    Merged: (r) => r.pullRequest?.state === 'merged',
    'Closed unmerged': (r) => r.pullRequest?.state === 'closed',
};
const opt = (v, n) => '<option value="' + esc(v) + '">' + esc(n) + '</option>';

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const number = (r) => (r.pullRequest || r.issue).number;
// Both the table and the comparison use the same priority states, including empty ones.
function states(definitions) {
    return definitions.map(([name, reason], index) => ({ level: index + 1, name, reason }));
}
const maintainerGroups = states([
    ['Re-review', 'Review again after feedback was addressed'],
    ['Confirmed', 'A tester confirmed the fix'],
    ['Filed by you', 'Review a PR for an issue you filed'],
    ['Decision', 'Decide how to unblock work'],
    ['First review', 'First review while awaiting testing'],
    ['Needs work', 'Work or verification is still needed'],
    ['On hold', 'Work is paused'],
]);
const botGroups = states([
    ['Feedback', 'Address open maintainer feedback'],
    ['Conflict', 'Resolve a merge conflict'],
    ['Blocked', 'Feedback is blocked or waiting on a dependency'],
    ['CI passed', 'In “For your review” with a clean merge and passing CI'],
    ['Other review', 'Other PRs in “For your review”'],
    ['CI failed', 'Investigate remaining CI failures'],
    ['Follow-up', 'Other follow-ups and monitoring'],
    ['On hold', 'Work is paused'],
    ['No PR', 'Issue without a pull request'],
]);
function maintainerGroup(r) {
    if (r.onHold || r.maintainer?.status === 'On hold') return 6;
    if (r.needsMaintainerDecision || r.maintainer?.status === 'Decision needed') return 3;
    if (waiting(r)) {
        if (reviewStage(r) === 'addressed') return 0;
        if (r.testing?.reply?.outcome === 'Confirmed') return 1;
        if (r.issue.yours) return 2;
        return 4;
    }
    return 5;
}
// This is the existing AIR work order, including its per-request priority overrides.
function botGroup(r) {
    if (r.maintainer?.status === 'Open' || reviewStage(r) === 'changes') return 0;
    if (!r.pullRequest) return 8;
    if (r.onHold) return 7;
    if (r.pullRequest.merge === 'Conflict') return 1;
    if (r.maintainer) return 2;
    if (review(r)) return green(r) ? 3 : 4;
    return r.ci?.state === 'Failing' ? 5 : 6;
}

function lastEvent(r) {
    const e = r.priorityEvents || {};
    const dates = [e.checks, e.feedback, e.response, e.request]
        .map((d) => Date.parse(d))
        .filter((t) => Number.isFinite(t) && t <= Date.parse(r.checked));
    const since = Date.parse(r.prioritySince);
    if (Number.isFinite(since) && since <= Date.parse(r.checked)) return since;
    return dates.length ? Math.max(...dates) : Infinity;
}

const maintainerState = (r) => (active(r) ? maintainerGroups[maintainerGroup(r)] : null);
const botState = (r) => (active(r) ? botGroups[botGroup(r)] : null);
function withinMaintainer(a, b) {
    return lastEvent(a) - lastEvent(b) || collator.compare(key(a.issue), key(b.issue));
}

function withinBot(a, b) {
    const feedback = botGroup(a) === 0 ? a.priority - b.priority : 0;
    return feedback || number(b) - number(a);
}

function priority(a, b) {
    if (!active(a) || !active(b)) return Number(active(b)) - Number(active(a)) || number(b) - number(a);
    return maintainerGroup(a) - maintainerGroup(b) || withinMaintainer(a, b);
}

function stateBadge(s) {
    return '<span class="state-level">' + s.level + '</span><span class="state-name">' + esc(s.name) + '</span>';
}

function groupList(title, groups, getState, activeRows) {
    const counts = new Map(groups.map((s) => [s, 0]));
    for (const r of activeRows) {
        const state = getState(r);
        counts.set(state, counts.get(state) + 1);
    }
    return (
        '<section><h3>' +
        title +
        '<span>Items</span></h3><ol>' +
        groups
            .map(
                (s) =>
                    '<li>' +
                    stateBadge(s) +
                    '<span class="state-reason">' +
                    esc(s.reason) +
                    '</span><b>' +
                    counts.get(s) +
                    '</b></li>',
            )
            .join('') +
        '</ol></section>'
    );
}

function stateCell(s) {
    return s ? '<span class="state" title="' + esc(s.reason) + '">' + stateBadge(s) + '</span>' : dash;
}

function stateNote(r) {
    if (!active(r)) return '';
    const t = lastEvent(r);
    const wait = Date.parse(r.prioritySince) === t ? 'Waiting since' : 'Wait estimated from';
    const reference = Number.isFinite(t)
        ? '<span class="rank-time">' + wait + ' ' + date(t) + ' · ' + time(t) + ' ET</span>'
        : '';
    const note = (who, s) =>
        '<span><b>' + who + ' ' + s.level + ' · ' + esc(s.name) + '</b> · ' + esc(s.reason) + '</span>';
    return (
        '<div class="rank-note">' +
        note('Maintainer', maintainerState(r)) +
        note('Bot', botState(r)) +
        reference +
        '</div>'
    );
}
const mergeRank = { Conflict: 4, Unknown: 3, Clean: 2, merged: 1, closed: 0 };
const ciRank = { Failing: 4, Incomplete: 3, Pending: 2, Unknown: 1, Passing: 0 };
const columns = {
    maintainer: (r) => maintainerState(r)?.level,
    bot: (r) => botState(r)?.level,
    issue: (r) => r.issue.number,
    pr: (r) => r.pullRequest?.number,
    intent: (r) => r.intent,
    machine: (r) => r.host,
    merge: (r) => {
        if (!r.pullRequest) return null;
        return mergeRank[isOpen(r) ? r.pullRequest.merge : r.pullRequest.state];
    },
    ci: (r) => (r.ci ? ciRank[r.ci.state] : null),
    request: (r) => r.testing?.request,
    reply: (r) => r.testing?.reply?.outcome || (r.testing?.url ? 'Waiting' : null),
    review: reviewLabel,
    next: nextStep,
};
const firstDesc = new Set(['issue', 'pr', 'merge', 'ci']);

const hint = (text, k = '') => '<div class="sub ' + k + '">' + esc(text) + '</div>';
const tag = (s, k = '') => '<span class="badge ' + k + '">' + esc(s) + '</span>';
const dash = '<span class="dim" aria-label="Not applicable">—</span>';
const identity = (x, type) =>
    ext(
        url(x, type),
        '<span class="slug">' + esc(short(x)) + '</span><span class="title">' + esc(x.title) + '</span>',
        'identity',
        key(x) + ' · ' + x.title + ' on GitHub',
    );
const decision = {
    APPROVED: 'Approved',
    REVIEW_REQUIRED: 'Review required',
    CHANGES_REQUESTED: 'Changes requested',
};
const names = (s) =>
    s
        .replace('SonarCloud Code Analysis', 'SonarCloud')
        .replace('Build (ubuntu-latest, Qt6)', 'Ubuntu · Qt 6')
        .replace('Linux Copr / call-copr-ci / ', 'Copr · ')
        .replace('Linux / AppImage-aarch64', 'ARM64 AppImage')
        .replace('Linux / AppImage-x86_64', 'x64 AppImage')
        .replace('publish-screenshots', 'Screenshots')
        .replace('Homebrew / macos-', 'Homebrew · macOS ')
        .replace('Archlinux / Archlinux', 'Arch Linux')
        .replace(' / ', ' · ');
function checkSummary(c) {
    const failed = c.counts.failed;
    if (!failed) return c.state === 'Passing' ? c.counts.passed + ' passed' : c.total + ' reported';
    const first = c.details.find((job) => job.status === 'failed');
    return names(first.name) + (failed > 1 ? ' +' + (failed - 1) : '');
}

function ciCell(c, id, p) {
    if (!c) return dash;
    const failed = c.counts.failed;
    const ok = c.state === 'Passing';
    const label = failed ? failed + ' of ' + c.total + ' failed' : c.state;
    const tone = { Passing: 'ok', Failing: 'bad' }[c.state] || 'warn';
    const cause = c.attribution === 'Unverified' ? 'Cause unknown' : c.attribution;
    const title = 'Check details for ' + short(p) + ' · ' + label;
    return `<button class="check toggle" type="button" aria-expanded="false" aria-controls="${id}"
        aria-label="${esc(title)}"><span class="status ${tone}">${ok ? icon.check : ''}${esc(label)}${icon.down}</span>
        ${hint(checkSummary(c))}${cause ? hint(cause, 'cause') : ''}</button>`;
}

function checkCounts(counts) {
    return ['failed', 'passed', 'pending', 'cancelled', 'skipped', 'neutral', 'stale']
        .filter((k) => counts[k] || k === 'failed' || k === 'passed')
        .map((k) => {
            const tone = k === 'failed' && counts[k] ? 'bad' : '';
            return `<span class="${tone}">${counts[k]} ${k}</span>`;
        })
        .join(' · ');
}

function jobDetails(jobs, checks) {
    if (!jobs.length) return '';
    const items = [...jobs]
        .sort((a, b) => (a.status !== 'failed') - (b.status !== 'failed'))
        .map((job) => {
            const tone = job.status === 'failed' ? 'bad' : 'dim';
            const step = job.step ? `<span class="jobstep"> · ${esc(job.step)}</span>` : '';
            const link = ext(job.url || checks, esc(job.name) + icon.arrow);
            return `<div><span class="job ${tone}">${esc(job.status)}</span><div>${link}${step}</div></div>`;
        });
    return `<div class="jobs">${items.join('')}</div>`;
}

function checkDetails(ci, pr) {
    if (!ci) return '';
    const checks = url(pr) + '/checks';
    const gap = ci.gap ? `<p class="warn">${esc(ci.gap)}</p>` : '';
    const assessment = ci.assessment
        ? `<p><b>${esc(ci.attribution || 'Unverified')}</b> · ${esc(ci.assessment)}</p>`
        : '';
    return `<div class="analysis">
        <div class="detailHead"><strong>CI · ${ci.total} reported</strong>${ext(checks, 'View checks ' + icon.arrow)}</div>
        <div class="counts">${checkCounts(ci.counts)}</div>
        ${gap}${assessment}${jobDetails(ci.details, checks)}
    </div>`;
}

function prDetails(r) {
    const pr = r.pullRequest;
    if (!pr) return '<p>There is no pull request yet.</p>';
    const relationships = { Refs: 'References this issue only.', Unclear: 'Issue intent unclear.' };
    const link = ext(url(pr), esc(short(pr)));
    const relationship = relationships[r.intent] || 'Linked to close this issue.';
    const summary = `<p>${link} · ${esc(pr.state)}${pr.draft ? ' · Draft' : ''} · ${relationship}</p>`;
    if (!isOpen(r)) return summary;
    const status = decision[pr.reviewDecision] || 'No decision';
    return summary + `<p><b>GitHub review</b> · ${esc(status)}</p>` + reviewDetails(r);
}

function testingDetails(testing) {
    if (!testing?.url) return '';
    const reply = testing.reply;
    const result = reply ? ext(reply.url, 'Tester reply') + ' · ' + esc(reply.summary) : 'Awaiting a reply';
    return `<p>${ext(testing.url, 'Testing request')} · ${result}</p>`;
}

function details(r, id, moment) {
    const { issue, pullRequest: pr, maintainer: m } = r;
    const author = issue.yours ? 'Filed by you' : esc('@' + issue.author);
    const feedback = m ? `<p>${ext(m.url, 'Maintainer feedback')} · ${esc(m.request)}</p>` : '';
    const notes = `<div class="notes"><strong>Issue and review</strong>
        <p>${ext(url(issue, 'issues'), esc(short(issue)))} · ${esc(issue.state)} · ${author}</p>
        ${prDetails(r)}${feedback}${testingDetails(r.testing)}
    </div>`;
    let source = `${esc(r.host)} report · ${moment(r.reported)} ET`;
    if (pr) {
        const commit = ext('https://github.com/' + pr.repository + '/commit/' + pr.head, esc(pr.head.slice(0, 8)));
        source += ` &nbsp; / &nbsp; GitHub · ${moment(r.checked)} ET &nbsp; / &nbsp; ${esc(pr.base)} ← ${commit}`;
    }
    return `<tr class="extra" hidden id="${id}"><td colspan="12">${stateNote(r)}
        <div class="inspection">${checkDetails(r.ci, pr)}${notes}</div>
        <div class="source">${source}</div>
    </td></tr>`;
}

function reviewLabel(r) {
    const stage = reviewStage(r);
    if (!stage) return null;
    if (r.maintainer) return r.maintainer.status;
    if (stage === 'approved') return 'Approved';
    if (stage === 'changes') return 'Changes requested';
    if (waiting(r)) return stage === 'first' ? 'First review' : 'Re-review';
    if (stage === 'addressed') return 'Addressed';
    if (stage === 'unverified' && r.review?.source) return 'Check feedback';
    return stage === 'first' ? 'Not reviewed' : 'Unknown';
}

function reviewCell(r) {
    const h = r.review,
        m = r.maintainer,
        stage = reviewStage(r);
    if (!stage) return dash;
    if (m)
        return ext(
            m.url,
            tag(m.status, m.status === 'Open' ? 'warn' : '') + hint(m.request),
            'feedback',
            'Read maintainer feedback · ' + m.request,
        );
    if (stage === 'approved') return tag('Approved', 'ok');
    if (stage === 'changes') return tag('Changes requested', 'warn');
    if (waiting(r)) {
        const text = reviewLabel(r);
        const mark = '<span class="review-wait">' + icon.clock + text + '</span>';
        return stage === 'first'
            ? mark
            : ext(h.source, mark, 'feedback', 'Read the previous review') + hint('Feedback addressed');
    }
    if (stage === 'addressed')
        return (
            ext(h.addressedBy, 'Addressed ' + icon.arrow, 'feedback', 'View the update addressing feedback') +
            hint('Re-review deferred')
        );
    if (stage === 'unverified' && h?.source) return ext(h.source, 'Check feedback ' + icon.arrow, 'feedback');
    return '<span class="dim">' + (stage === 'first' ? 'Not reviewed' : 'Unknown') + '</span>';
}

function reviewDetails(r) {
    const h = r.review,
        stage = reviewStage(r);
    if (stage === 'addressed')
        return (
            '<p>' +
            ext(h.source, 'Previous review') +
            ' · ' +
            ext(h.addressedBy, 'Update addressing feedback') +
            ' · ' +
            esc(h.summary || 'Feedback addressed on this head.') +
            '</p>'
        );
    if (stage === 'first') return '<p>No maintainer review recorded for this PR.</p>';
    if (stage === 'unverified' && h?.source)
        return (
            '<p>' +
            ext(h.source, 'Earlier feedback') +
            ' · ' +
            esc(h.summary || 'Check whether this request was addressed.') +
            '</p>'
        );
    return '';
}

function mergeCell(r) {
    const pr = r.pullRequest;
    if (!pr) return dash;
    if (!isOpen(r)) return tag(pr.state === 'merged' ? 'Merged' : 'Closed');
    if (pr.merge === 'Clean') return '<span class="status ok">' + icon.check + 'Clean</span>';
    return tag(pr.merge, pr.merge === 'Conflict' ? 'bad' : 'warn');
}

function requestCell(testing) {
    if (!testing) return dash;
    if (testing.url) return ext(testing.url, 'Sent ' + icon.arrow, 'sent');
    return '<span class="dim">' + esc(testing.request) + '</span>';
}

function replyCell(testing) {
    if (!testing?.reply) return testing?.url ? '<span class="dim">Waiting</span>' : dash;
    const { url, outcome } = testing.reply;
    return ext(url, esc(outcome) + icon.arrow, outcome === 'Confirmed' ? 'positive' : 'mixed');
}

function pullRequestCell(pr) {
    if (!pr) return '<span class="dim">No PR yet</span>';
    const draft = pr.draft ? tag('Draft') : '';
    return identity(pr, 'pull') + '<div class="links">' + metrics(pr) + draft + '</div>';
}

function makeRow(r, i, headers, moment) {
    const { issue, pullRequest: p, ci: c, testing: t } = r;
    const id = 'details-' + i;
    const more =
        '<button class="expand toggle" type="button" aria-controls="' +
        id +
        '" aria-expanded="false" aria-label="Show details for ' +
        esc(key(p || issue)) +
        '">' +
        icon.down +
        '</button>';
    const issueCell = identity(issue, 'issues') + (issue.state === 'closed' ? tag('Closed') : '');
    const intentClass = r.intent === 'Refs' ? '' : 'info';
    const step = nextStep(r);
    const cols = [
        stateCell(maintainerState(r)),
        stateCell(botState(r)),
        issueCell,
        pullRequestCell(p),
        r.intent ? tag(r.intent, intentClass) : dash,
        esc(r.host),
        mergeCell(r),
        ciCell(c, id, p),
        requestCell(t),
        replyCell(t),
        reviewCell(r),
        '<div class="action"><span>' + esc(step) + '</span>' + more + '</div>',
    ];
    return (
        '<tbody><tr class="record">' +
        cols
            .map(
                (val, j) =>
                    '<td data-label="' +
                    esc(headers[j]) +
                    '"' +
                    (j > 5 ? ' data-stage="' + (j - 5) + '"' : '') +
                    '><div class="content">' +
                    val +
                    '</div></td>',
            )
            .join('') +
        '</tr>' +
        details(r, id, moment) +
        '</tbody>'
    );
}
const menus = ['repo', 'host', 'filter'];
const choices = {
    repo: (r) => [repo(r), r.issue.repository],
    host: (r) => [r.host],
    filter: (r) => Object.keys(filters).filter((name) => filters[name](r)),
};

function initialize(root, sources) {
    const $ = (id) => root.querySelector('#' + id);
    const newest = sources
        .map((s) => s.githubCheckedAt)
        .sort((a, b) => Date.parse(a) - Date.parse(b))
        .at(-1);
    const moment = (s) => (date(s) === date(newest) ? '' : date(s) + ' ') + time(s);
    const same = sources.every((s) => s.githubCheckedAt === newest);
    $('stamp').innerHTML =
        '<b>Snapshot · ' +
        esc(date(newest)) +
        '</b><div>' +
        sources
            .map(
                (s) =>
                    esc(s.machine.name) +
                    ' ' +
                    moment(s.reportedAt) +
                    (same ? '' : ' / GitHub ' + moment(s.githubCheckedAt)),
            )
            .join(' <span>·</span> ') +
        (same ? ' <span>·</span> GitHub ' + time(newest) : '') +
        ' ET</div>';

    const data = combineReports(sources);

    let view = 'Active',
        page = 0;
    const size = 15;
    $('filter').innerHTML = opt('Any status', 'Any status');
    $('totals').textContent =
        new Set(data.map((r) => key(r.issue))).size +
        ' issues tracked · ' +
        data.filter(isOpen).length +
        ' open PRs · ' +
        data.filter((r) => !r.pullRequest).length +
        ' without a PR';
    $('views').innerHTML = Object.entries(views)
        .map(
            ([k, v]) =>
                '<button type="button" data-v="' + k + '">' + k + ' <b>' + data.filter(v).length + '</b></button>',
        )
        .join('');
    const table = root.querySelector('table');
    $('compare').onclick = () => {
        const panel = $('priorities');
        panel.hidden = !panel.hidden;
        $('compare').setAttribute('aria-expanded', String(!panel.hidden));
    };
    const headings = Array.from(table.tHead.rows[0].cells);
    const headers = headings.map((h) => h.lastChild.textContent.trim());

    const activeRows = data.filter(active);

    $('priority-lists').innerHTML =
        groupList('Maintainer priority', maintainerGroups, maintainerState, activeRows) +
        groupList('Bot priority', botGroups, botState, activeRows);

    let sortKey = 'maintainer',
        direction = 1;
    function compareRows(a, b) {
        const value = columns[sortKey],
            x = value(a),
            y = value(b);
        if (x == null || y == null) return (x == null) - (y == null) || priority(a, b);
        const diff = typeof x === 'number' ? x - y : collator.compare(x, y);
        const failed = sortKey === 'ci' ? a.ci.counts.failed - b.ci.counts.failed : 0;
        if (diff || failed) return direction * (diff || failed);
        if (sortKey === 'bot') return withinBot(a, b);
        return priority(a, b);
    }

    function changeSort(key, restore = false) {
        if (restore) direction = 1;
        else if (key === sortKey) direction = -direction;
        else direction = firstDesc.has(key) ? -1 : 1;
        sortKey = key;
        page = 0;
        render();
        if (table.getBoundingClientRect().top < 0) table.scrollIntoView({ block: 'start' });
    }
    const neutralArrows = svg('m7 9 5-5 5 5M7 15l5 5 5-5');
    const upArrow = svg('M12 20V4m-6 6 6-6 6 6');
    const downArrow = svg('M12 4v16m-6-6 6 6 6-6');
    headings.forEach((th, i) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'sort-field';
        button.innerHTML =
            '<span>' +
            esc(headers[i]).replace(' priority', '<span class="rank-word"> priority</span>') +
            '</span><span class="sort-icon" aria-hidden="true"></span>';
        th.lastChild.replaceWith(button);
        th.addEventListener('click', () => changeSort(th.dataset.sort));
    });
    function showSort() {
        let label = '';
        headings.forEach((th, i) => {
            const key = th.dataset.sort,
                selected = key === sortKey,
                button = th.querySelector('button');
            const order = direction === 1 ? 'ascending' : 'descending';
            if (selected) {
                th.setAttribute('aria-sort', order);
                label = headers[i] + ' ' + (direction === 1 ? '↑' : '↓');
            } else th.removeAttribute('aria-sort');
            const nextDesc = selected ? direction === 1 : firstDesc.has(key);
            button.title = 'Sort ' + headers[i] + (nextDesc ? ' descending' : ' ascending');
            const arrow = direction === 1 ? upArrow : downArrow;
            button.lastChild.innerHTML = selected ? arrow : neutralArrows;
        });
        const defaultOrder = sortKey === 'maintainer' && direction === 1;
        $('restore-priority').hidden = defaultOrder;
        table.dataset.order = sortKey;
        return ' · ' + label;
    }
    $('restore-priority').onclick = () => {
        const current = table.tHead.querySelector('[aria-sort] button');
        changeSort('maintainer', true);
        current.focus({ preventScroll: true });
    };

    // A record may link an issue and a PR from different repositories.
    const menuValues = new Map(data.map((r) => [r, Object.fromEntries(menus.map((id) => [id, choices[id](r)]))]));
    function restrictMenu(id, rows) {
        const select = $(id),
            selected = select.value;
        const possible = new Set(rows.flatMap((r) => menuValues.get(r)[id]));
        // Keep an explicit selection visible if the user types a search with no hits.
        if (selected) possible.add(selected);
        const values =
            id === 'filter'
                ? Object.keys(filters).filter((name) => name === 'Any status' || possible.has(name))
                : ['', ...Array.from(possible).filter(Boolean).sort(collator.compare)];
        const options = values.map((v) => opt(v, v || (id === 'repo' ? 'All repositories' : 'All'))).join('');
        if (select.innerHTML !== options) {
            select.innerHTML = options;
            select.value = selected;
        }
    }

    function matchingRows(changeTab) {
        const terms = $('q').value.trim().toLowerCase().split(/\s+/);
        const scope = data.filter((row) => views[view](row));
        const hits = scope.filter((r) => {
            const text = [
                key(r.issue),
                key(r.pullRequest),
                r.issue.title,
                r.pullRequest?.title,
                r.host,
                r.intent,
                r.maintainer?.request,
                r.issue.author,
                nextStep(r),
                r.review?.summary,
                r.testing?.reply?.summary,
                r.ci?.assessment,
                r.ci?.attribution,
                ...(r.ci?.details || []).flatMap((x) => [x.name, x.step, names(x.name)]),
            ]
                .join(' ')
                .toLowerCase();
            return terms.every((t) => text.includes(t));
        });
        const selected = Object.fromEntries(menus.map((id) => [id, $(id).value]));
        const matches = (r, id) => !selected[id] || menuValues.get(r)[id].includes(selected[id]);
        if (changeTab) {
            // Retain compatible selections. Drop any that would leave the new tab empty.
            let valid = hits.length ? hits : scope;
            for (const id of menus) {
                const filtered = valid.filter((r) => matches(r, id));
                if (filtered.length) valid = filtered;
                else {
                    $(id).selectedIndex = 0;
                    selected[id] = $(id).value;
                }
            }
        }
        // Each menu ignores its own selection so a different valid option is always reachable.
        for (const id of menus) {
            restrictMenu(
                id,
                hits.filter((r) => menus.every((other) => other === id || matches(r, other))),
            );
        }
        return hits.filter((r) => menus.every((id) => matches(r, id)));
    }

    function resultContext(list) {
        if (view === 'For your review') {
            return ' · ' + list.filter(green).length + ' passing and clean · Includes negative replies';
        }
        if ($('filter').value === 'Awaiting maintainer review') {
            return ' · ' + list.filter(both).length + ' also waiting for testers';
        }
        return '';
    }

    function render(changeTab = false) {
        const list = matchingRows(changeTab).sort(compareRows);
        const end = Math.max(1, Math.ceil(list.length / size));
        page = Math.max(0, Math.min(page, end - 1));
        const start = page * size;
        Array.from(table.tBodies).forEach((x) => x.remove());
        table.insertAdjacentHTML(
            'beforeend',
            list
                .slice(start, start + size)
                .map((row, index) => makeRow(row, index, headers, moment))
                .join('') ||
                '<tbody><tr><td colspan="12" class="empty">No matches. Reset the filters or try All issues.</td></tr></tbody>',
        );
        $('result').textContent =
            (list.length
                ? 'Showing ' + (start + 1) + '–' + Math.min(list.length, start + size) + ' of ' + list.length
                : 'No matches') +
            resultContext(list) +
            showSort();
        $('page').textContent = 'Page ' + (page + 1) + ' of ' + end;
        $('prev').disabled = !page;
        $('next').disabled = page + 1 >= end;
        for (const b of $('views').children) b.setAttribute('aria-pressed', b.dataset.v === view);
    }
    table.addEventListener('click', (e) => {
        if (e.target.closest('a')) return;
        const row = e.target.closest('.record');
        if (!row) return;
        const d = row.nextElementSibling;
        d.hidden = !d.hidden;
        for (const btn of row.querySelectorAll('.toggle')) btn.setAttribute('aria-expanded', String(!d.hidden));
        row.classList.toggle('expanded', !d.hidden);
    });
    $('views').onclick = (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        view = b.dataset.v;
        page = 0;
        render(true);
    };
    for (const id of ['q', ...menus])
        $(id).addEventListener(id === 'q' ? 'input' : 'change', () => {
            page = 0;
            render();
        });
    $('reset').onclick = () => {
        view = 'Active';
        sortKey = 'maintainer';
        direction = 1;
        page = 0;
        $('q').value = '';
        for (const id of menus) $(id).selectedIndex = 0;
        render();
    };
    function move(d) {
        page += d;
        render();
        $('views').scrollIntoView({ block: 'start' });
    }
    $('prev').onclick = () => move(-1);
    $('next').onclick = () => move(1);
    render();
}

document.addEventListener('DOMContentLoaded', loadAir);

/* istanbul ignore next */
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { initialize, loadAir };
}
