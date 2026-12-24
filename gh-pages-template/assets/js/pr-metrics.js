'use strict';

const DAY = 86400000;
const MINUTE = 60000;
const UPDATE_INTERVAL = 3 * 60 * MINUTE; // update-pages.yml runs every three hours.
const PAGE_SIZE = 25;
const COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const CHECKS = {
    SUCCESS: 'Passed', FAILURE: 'Failed', ERROR: 'Failed', PENDING: 'Pending', EXPECTED: 'Pending', NONE: 'No checks',
};
const DECISIONS = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested' };
const ICONS = {
    Ready: 'GitPullRequest', Draft: 'GitPullRequestDraft', Merged: 'GitMerge', Closed: 'GitPullRequestClosed',
    Approved: 'CircleCheck', 'Changes requested': 'MessageSquareDiff', Reviewed: 'MessageSquareText',
    'Not reviewed': 'MessageSquareDashed', 'Review required': 'Clock',
    Passed: 'CircleCheck', Failed: 'CircleX', Pending: 'Clock', 'No checks': 'CircleMinus', Unknown: 'CircleQuestionMark',
};
const REACTIONS = { THUMBS_UP: '👍', THUMBS_DOWN: '👎', LAUGH: '😄', HOORAY: '🎉', CONFUSED: '😕', HEART: '❤️', ROCKET: '🚀', EYES: '👀' };

// The same predicates drive the summary, group totals and the drill-downs.
const METRICS = {
    open: ['Open', 'open'],
    ready: ['Ready', 'ready'],
    draft: ['Draft', 'draft'],
    needs: ['Needs review', 'ready', 'none'],
    reviewed: ['Reviewed', 'open', 'reviewed'],
    approved: ['Approved', 'open', 'approved'],
    changes: ['Changes requested', 'open', 'changes'],
    failed: ['Failed CI', 'open', '', 'Failed'],
    passed: ['Passed CI', 'open', '', 'Passed'],
    pending: ['Pending CI', 'open', '', 'Pending'],
    stale: ['Stale', 'stale'],
    submitted: ['Submitted', 'submitted'],
    merged: ['Merged', 'merged'],
    closed: ['Closed', 'closed'],
    unreviewed: ['Merged without review', 'merged', 'none'],
    unapproved: ['Merged without approval', 'unapproved'],
};

function organization(repo) {
    return repo.includes('/') ? repo.split('/')[0] : 'LizardByte';
}

function timestamp(value) {
    return new Date(value).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function duration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    if (ms < DAY / 24) return Math.round(ms / MINUTE) + ' min';
    return ms < DAY ? (ms / DAY * 24).toFixed(1) + ' h' : (ms / DAY).toFixed(1) + ' d';
}

function relativeTime(ms) {
    const minutes = ms / MINUTE;
    if (minutes < 1) return 'just now';
    if (minutes < 60) return Math.floor(minutes) + ' min ago';
    const hours = Math.floor(minutes / 60);
    return hours + (hours === 1 ? ' hour ago' : ' hours ago');
}

function updateClocks(root, built, now) {
    const next = built + UPDATE_INTERVAL;
    const estimate = root.querySelector('#estimate');
    const local = new Date(next).toLocaleString(undefined, {weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'});
    root.querySelector('#elapsed').textContent = relativeTime(Math.max(0, now - built));
    estimate.classList.toggle('warning', now > next);
    estimate.textContent = now > next ? '⚠ Update overdue · expected ' + local : 'Next update ≈ ' + local;
    for (const clock of root.querySelectorAll('time[data-since]')) {
        clock.textContent = duration(now - Number(clock.dataset.since));
    }
}

function lifetimeCounts(history, metadata, notices, now, repos) {
    const totals = new Map();
    let complete = metadata.registry_fresh && metadata.organization_status.every(org => org.status === 'ok')
        && repos.every(repo => history[repo]);
    for (const [repo, data] of Object.entries(history)) {
        if (!data) {
            complete = false;
            notices.append(element('li', repo + ' · all-time merges unavailable'));
            continue;
        }
        if (now - Date.parse(data.collected_at) > 6 * 3600000) {
            notices.append(element('li', repo + ' · all-time merges last collected ' + timestamp(data.collected_at)));
        }
        for (const [author, count] of Object.entries(data.counts)) {
            totals.set(author, (totals.get(author) || 0) + count);
        }
    }
    return (repo, id) => ({
        repoMerges: id && history[repo] ? history[repo].counts[id] ?? 0 : null,
        orgMerges: id && complete ? totals.get(id) ?? 0 : null,
    });
}

function mergeColumns(includeRepo) {
    const columns = [['orgMerges', 'All orgs', row => row.orgMerges ?? '—']];
    if (includeRepo) columns.unshift(['repoMerges', 'This repo', row => row.repoMerges ?? '—']);
    return columns;
}

function accountType(isBot) {
    if (isBot == null) return 'Unknown';
    return isBot ? 'Bot' : 'Person';
}

function pullStatus(pr) {
    if (pr.state === 'open') return pr.draft ? 'Draft' : 'Ready';
    return pr.state === 'merged' ? 'Merged' : 'Closed';
}

function authorKey(pr) {
    return pr.author_id ? `id:${pr.author_id}` : `login:${pr.author || '(unknown)'}`;
}

function indexAuthors(repos, caches) {
    const authors = new Map();
    for (const repo of repos) {
        const {collected_at, pull_requests} = caches[repo];
        for (const pr of pull_requests) {
            const key = authorKey(pr);
            // Older snapshots only recorded the collection time for the full open set.
            const fallback = pr.state === 'open' ? collected_at : pr.updated_at;
            const observed = Date.parse(pr.author_observed_at ?? fallback) || 0;
            if (!authors.has(key) || observed > authors.get(key).observed) {
                authors.set(key, {name: pr.author || '(unknown)', observed});
            }
        }
    }
    return authors;
}

function normalize(pr, repo, lifetime, authors) {
    const open = pr.state === 'open';
    const created = Date.parse(pr.created_at);
    const updated = Date.parse(pr.updated_at);
    const merged = Date.parse(pr.merged_at);
    const closed = Date.parse(pr.closed_at);
    const reviewed = pr.review_count > 0;
    const decision = DECISIONS[pr.review_decision];
    const reactions = pr.reactions.map(r => `${REACTIONS[r.content]} ${r.count}`).join(' ');
    const key = authorKey(pr);
    const author = authors.get(key).name;
    const account = accountType(pr.is_bot);
    const repoPath = repo.includes('/') ? repo : 'LizardByte/' + repo;
    return {
        ...pr, ...lifetime(repo, pr.author_id), repo, author, account, open, created, updated, merged, closed, reviewed, reactions,
        authorKey: key,
        url: `https://github.com/${repoPath}/pull/${pr.number}`,
        status: pullStatus(pr),
        issueCount: pr.closing_issues?.length,
        review: decision || (reviewed ? 'Reviewed' : 'Not reviewed'),
        ci: CHECKS[pr.check_state] || 'Unknown',
        reactionCount: pr.reactions.reduce((sum, r) => sum + r.count, 0),
        lines: pr.additions + pr.deletions,
        search: `#${pr.number} ${pr.title} ${repo} ${author}`.toLowerCase(),
    };
}

function inPeriod(pr, cutoff) {
    const submitted = pr.created >= cutoff;
    const merged = pr.state === 'merged' && pr.merged >= cutoff;
    const closed = pr.state === 'closed' && !pr.merged_at && pr.closed >= cutoff;
    if (!(pr.open || submitted || merged || closed)) return null;
    return {
        ...pr,
        age: (pr.merged || pr.closed) - pr.created,
        states: {
            all: true, open: pr.open, submitted, merged, closed,
            ready: pr.status === 'Ready', draft: pr.status === 'Draft',
            unapproved: merged && !pr.first_approval_at,
        },
        reviews: {
            none: !pr.reviewed, reviewed: pr.reviewed,
            approved: pr.review === 'Approved', changes: pr.review === 'Changes requested',
            required: pr.review_decision === 'REVIEW_REQUIRED',
            awaiting: pr.review === 'Reviewed',
        },
    };
}

function updateAges(pulls, now) {
    let changed = false;
    for (const pr of pulls) {
        pr.inactive = now - pr.updated;
        if (!pr.open) continue;
        pr.age = now - pr.created;
        const stale = pr.inactive >= 30 * DAY;
        if (pr.states.stale !== stale) changed = true;
        pr.states.stale = stale;
    }
    return changed;
}

function matches(pr, state, review, ci) {
    return pr.states[state] && (!review || pr.reviews[review]) && (!ci || pr.ci === ci);
}

function summarize(pulls) {
    const totals = {};
    for (const [key, [, state, review, ci]] of Object.entries(METRICS)) {
        totals[key] = pulls.filter(pr => matches(pr, state, review, ci)).length;
    }
    return totals;
}

function percentile(values, fraction) {
    if (!values.length) return null;
    const ordered = [...values].sort((a, b) => a - b);
    const index = (ordered.length - 1) * fraction;
    const lower = ordered[Math.floor(index)];
    return lower + (ordered[Math.ceil(index)] - lower) * (index % 1);
}

function elapsed(pulls, field) {
    return pulls.map(pr => Date.parse(pr[field]) - pr.created).filter(ms => ms >= 0);
}

function groupRows(pulls, key, repositories) {
    const groups = new Map();
    if (key === 'repo') {
        for (const repo of repositories) groups.set(repo, []);
    }
    for (const pr of pulls) {
        const value = key === 'author' ? pr.authorKey : pr.repo;
        if (!groups.has(value)) groups.set(value, []);
        groups.get(value).push(pr);
    }
    return Array.from(groups, ([value, group]) => ({
        value, name: key === 'author' ? group[0].author : value,
        account: group[0]?.account, repoMerges: group[0]?.repoMerges, orgMerges: group[0]?.orgMerges,
        ...summarize(group),
        median: percentile(elapsed(group.filter(pr => pr.states.merged), 'merged_at'), 0.5),
    }));
}

function compare(left, right, direction) {
    if (left == null) return right == null ? 0 : 1;
    if (right == null) return -1;
    if (typeof left === 'number') return (left - right) * direction;
    return COLLATOR.compare(left, right) * direction;
}

function element(tag, text, className = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
}

function action(text, click, title) {
    const button = element('button', text);
    button.title = title;
    button.addEventListener('click', click);
    return button;
}

function link(text, href) {
    const anchor = element('a', text);
    anchor.href = href;
    return anchor;
}

function authorLabel(name, key, account, select) {
    const label = action(name, () => select('author', key), 'Filter by author');
    if (account !== 'Person') label.append(element('small', account, 'badge'));
    return label;
}

function titleCell(pr, select) {
    const box = element('div', '', 'pull-title');
    const subline = element('div', '', 'pull-meta');
    subline.append(action(pr.repo, () => select('repo', pr.repo), 'Filter by repository'), ' ', link('#' + pr.number, pr.url));
    box.append(link(pr.title, pr.url), subline);
    return box;
}

function statusIcon(status) {
    const box = element('span', '', 'status-icon');
    box.title = status;
    const icon = globalThis.lucide?.icons[ICONS[status]];
    if (icon) {
        const svg = globalThis.lucide.createElement(icon);
        svg.setAttribute('aria-hidden', 'true');
        box.append(svg);
    }
    box.append(element('span', status, icon ? 'icon-label' : ''));
    return box;
}

function reviewCell(pr) {
    const box = element('div', '', 'review-icons');
    box.append(statusIcon(pr.review));
    if (pr.review_decision === 'REVIEW_REQUIRED') box.append(statusIcon('Review required'));
    return box;
}

function checkCell(pr) {
    const anchor = link('', pr.url + '/checks');
    anchor.append(statusIcon(pr.ci));
    if (pr.check_total > 0 && pr.check_success != null) {
        anchor.append(`${pr.check_success}/${pr.check_total}`);
        anchor.title = `${pr.ci} · ${pr.check_success} of ${pr.check_total} checks succeeded`;
    }
    return anchor;
}

function issueCell(pr) {
    if (!pr.closing_issues) return '—';
    const box = element('div', '', 'issue-links');
    const repo = pr.url.split('/pull/')[0];
    for (const issue of pr.closing_issues) {
        const path = 'https://github.com/' + issue.repository;
        const label = (path === repo ? '' : issue.repository) + '#' + issue.number;
        box.append(link(label, path + '/issues/' + issue.number));
    }
    if (pr.more_closing_issues) box.append(link('More…', pr.url));
    return box.childElementCount ? box : '0';
}

function dateCell(value, date, live) {
    const span = element('time', duration(value));
    if (Number.isFinite(date)) {
        span.title = timestamp(date);
        span.dateTime = new Date(date).toISOString();
        if (live) span.dataset.since = date;
    }
    return span;
}

function changeCell(pr) {
    const box = element('div', '', 'diff');
    box.append(element('span', '+' + pr.additions), element('span', '−' + pr.deletions));
    return box;
}

function pullColumns(select) {
    return [
        ['title', 'Pull request', pr => titleCell(pr, select)],
        ['author', 'Author', pr => authorLabel(pr.author, pr.authorKey, pr.account, select)],
        ...mergeColumns(true),
        ['status', 'State', pr => statusIcon(pr.status)],
        ['review', 'Review', reviewCell],
        ['ci', 'CI', checkCell],
        ['age', 'Age', pr => dateCell(pr.age, pr.created, pr.open)],
        ['updated', 'Updated', pr => dateCell(pr.inactive, pr.updated, true)],
        ['lines', 'Changes', changeCell],
        ['comment_count', 'Comments', pr => pr.comment_count ?? '—'],
        ['issueCount', 'Closes', issueCell],
        ['changed_files', 'Files'],
        ['review_count', 'Reviews'],
        ['reactionCount', 'Reactions', pr => pr.reactions || '—'],
        ['number', '#', pr => link('#' + pr.number, pr.url)],
        ['repo', 'Repository'],
    ];
}

function groupColumns(key, days, select, drill, repo) {
    const name = key === 'author'
        ? ['name', 'Author', row => authorLabel(row.name, row.value, row.account, select)]
        : ['name', 'Repository', row => action(row.name, () => select('repo', row.value), 'Filter by repository')];
    const history = new Set(['submitted', 'merged', 'closed']);
    const counts = ['open', 'ready', 'draft', ...history, 'needs', 'reviewed', 'approved', 'changes',
        'failed', 'passed', 'pending', 'stale'];
    const lifetime = key === 'author' ? mergeColumns(repo) : [];
    return [name, ...lifetime, ...counts.map(metric => {
        const label = METRICS[metric][0] + (history.has(metric) ? ` · ${days}d` : '');
        return [metric, label, row => row[metric]
            ? action(row[metric], () => drill(metric, key, row.value), `${row.name} · ${label}`)
            : '0'];
    }), ['median', 'Median merge', row => duration(row.median)]];
}

function renderTrend(root, pulls, days, built) {
    const chart = root.querySelector('#trend');
    if (!globalThis.Plotly) {
        chart.textContent = 'The activity chart could not load.';
        return;
    }
    // The rolling window can include partial UTC days at both ends.
    const start = Math.floor(built / DAY) - days;
    const dates = Array.from({length: Number(days) + 1}, (_, i) => new Date((start + i) * DAY).toISOString().slice(0, 10));
    // Resolve Jackal's light-dark() tokens before passing colors to Plotly.
    const swatch = element('span', '');
    root.append(swatch);
    const resolveColor = token => {
        swatch.style.color = `var(${token})`;
        return getComputedStyle(swatch).color;
    };
    const traces = [
        ['submitted', 'created', '--info', 'circle'],
        ['merged', 'merged', '--jackal-accent', 'diamond'],
        ['closed', 'closed', '--bad', 'square'],
    ].map(([key, field, color, symbol]) => {
        const counts = dates.map(() => 0);
        for (const pr of pulls) {
            if (pr.states[key]) counts[Math.floor(pr[field] / DAY) - start]++;
        }
        return {
            x: dates, y: counts, name: METRICS[key][0], type: 'scatter',
            mode: days <= 30 ? 'lines+markers' : 'lines', marker: {symbol},
            line: {color: resolveColor(color), width: 2.5},
            hovertemplate: METRICS[key][0] + ' · %{y}<extra></extra>',
        };
    });
    const gridcolor = resolveColor('--jackal-border');
    swatch.remove();
    const maxCount = Math.max(...traces.flatMap(trace => trace.y));
    const font = {color: getComputedStyle(root).color};
    globalThis.Plotly.react(chart, traces, {
        margin: {l: 40, r: 24, t: 65, b: 55},
        paper_bgcolor: 'transparent', plot_bgcolor: 'transparent', font,
        hoverlabel: {bgcolor: getComputedStyle(chart).backgroundColor, bordercolor: gridcolor, font},
        legend: {orientation: 'h', y: 1.24}, hovermode: 'x unified',
        xaxis: {type: 'date', showgrid: false, fixedrange: true, tickformat: '%b %d', hoverformat: '%b %d, %Y'},
        yaxis: {range: [0, Math.max(1, Math.ceil(maxCount * 1.1))], gridcolor, fixedrange: true, dtick: maxCount < 6 ? 1 : undefined},
    }, {responsive: true, displayModeBar: false});
}

function renderActivity(root, pulls, totals, days, drill, built) {
    root.querySelector('#activity-days').textContent = days;
    const outcomes = root.querySelector('#outcomes');
    outcomes.replaceChildren();
    for (const key of ['submitted', 'merged', 'closed', 'unreviewed', 'unapproved']) {
        const button = action(METRICS[key][0], () => drill(key), 'Show matching PRs');
        button.append(element('strong', totals[key]));
        outcomes.append(button);
    }
    const completed = totals.merged + totals.closed;
    const rate = completed ? (100 * totals.merged / completed).toFixed(1) + '%' : '—';
    const rateBox = element('div', 'Merge rate');
    rateBox.append(element('strong', rate));
    outcomes.append(rateBox);
    renderTrend(root, pulls, days, built);
    const merged = pulls.filter(pr => pr.states.merged);
    const body = root.querySelector('tbody');
    body.replaceChildren();
    for (const [field, event] of [['first_review_at', 'First review'], ['first_approval_at', 'First approval'], ['merged_at', 'Merge']]) {
        const values = elapsed(merged, field);
        const row = body.insertRow();
        for (const text of [event, values.length, duration(percentile(values, 0.5)), duration(percentile(values, 0.75))]) {
            row.insertCell().textContent = text;
        }
    }
    const sum = key => merged.reduce((total, pr) => total + pr[key], 0).toLocaleString();
    root.querySelector('#lines').textContent = `Merged changes · +${sum('additions')} / −${sum('deletions')} lines`;
}

function renderHeaders(header, columns, sort, onSort) {
    const focus = header.contains(document.activeElement);
    header.replaceChildren();
    for (const [key, label] of columns) {
        const th = element('th', '');
        th.scope = 'col';
        const button = action(label, () => onSort(key), 'Sort by ' + label);
        if (key === sort.key) th.setAttribute('aria-sort', sort.direction === 1 ? 'ascending' : 'descending');
        if (['repoMerges', 'orgMerges'].includes(key)) {
            th.append(element('small', 'All-time merges'));
        }
        th.append(button);
        header.append(th);
    }
    if (focus) header.querySelector('[aria-sort] button').focus();
}

function resultCount(view, start, total) {
    const [singular, plural] = {
        pulls: ['pull request', 'pull requests'],
        authors: ['author', 'authors'],
        repos: ['repository', 'repositories'],
    }[view];
    if (!total) return 'No ' + plural;
    if (total === 1) return '1 ' + singular;
    return `${start + 1}–${Math.min(start + PAGE_SIZE, total)} of ${total} ${plural}`;
}

function pinHeader(table) {
    // Horizontal overflow makes the wrapper the CSS sticky container. Keep the real
    // header in the table so horizontal scrolling, column widths and sorting stay aligned.
    const nav = document.querySelector('.site-header');
    const edge = Math.max(0, nav?.getBoundingClientRect().bottom ?? 0);
    const bounds = table.getBoundingClientRect();
    const offset = Math.min(edge - bounds.top, bounds.height - table.tHead.offsetHeight);
    table.tHead.style.transform = `translateY(${Math.max(0, offset)}px)`;
}

function renderTable(root, columns, rows, sort, onSort, view) {
    const table = root.querySelector('table');
    renderHeaders(table.tHead.rows[0], columns, sort, onSort);
    const body = table.tBodies[0];
    rows.sort((a, b) => compare(a[sort.key], b[sort.key], sort.direction));
    body.replaceChildren();
    const start = sort.page * PAGE_SIZE;
    for (const data of rows.slice(start, start + PAGE_SIZE)) {
        const row = body.insertRow();
        for (const [key, , render] of columns) {
            const cell = row.insertCell();
            cell.dataset.column = key;
            if (['review', 'status', 'ci'].includes(key)) cell.dataset.value = data[key];
            cell.append(render ? render(data) : data[key]);
        }
    }
    const total = rows.length;
    const pages = Math.ceil(total / PAGE_SIZE);
    root.querySelector('#count').textContent = resultCount(view, start, total);
    root.querySelector('#empty').hidden = total > 0;
    table.hidden = total === 0;
    root.querySelector('#pager').hidden = pages <= 1;
    root.querySelector('#page').textContent = `${sort.page + 1} / ${pages}`;
    root.querySelector('#prev').disabled = sort.page === 0;
    root.querySelector('#next').disabled = sort.page + 1 >= pages;
    pinHeader(table);
}

function showSnapshot(root, caches, metadata, now) {
    const notices = root.querySelector('#notices');
    const warn = text => notices.append(element('li', text));
    if (!metadata.registry_fresh) warn('Using the last known organization list.');
    for (const org of metadata.organization_status) {
        if (org.status !== 'ok') warn(`${org.name} · inventory ${org.status}`);
    }
    for (const [repo, cache] of Object.entries(caches)) {
        const collected = Date.parse(cache?.collected_at);
        if (cache && 'history_checkpoint' in cache) warn(`${repo} · completed PR history is incomplete`);
        if (!cache) warn(`${repo} · unavailable`);
        else if (!Number.isFinite(collected)) warn(`${repo} · collection time unknown`);
        else if (now - collected > 6 * 3600000) warn(`${repo} · last collected ${timestamp(collected)}`);
    }
    root.querySelector('#snapshot').textContent = 'Built ' + timestamp(now);
    if (notices.childElementCount) {
        const summary = root.querySelector('summary');
        summary.className = 'warning';
        summary.textContent = `Some data is stale or missing · ${notices.childElementCount} notices`;
    }
}

function populate(select, values) {
    for (const value of [...new Set(values)].sort(COLLATOR.compare)) select.add(new Option(value, value));
}

function limitChoices(select, values) {
    const allowed = new Set(values);
    for (const option of select.options) {
        // Keep the current selection and the way back to an unfiltered view.
        const hidden = Boolean(option.value && !option.selected && !allowed.has(option.value));
        if (option.hidden !== hidden) {
            option.hidden = hidden;
            option.disabled = hidden;
        }
    }
}

function filterScope(get, pulls) {
    const org = get('org').value;
    const repo = get('repo');
    const account = get('account');
    const author = get('author');
    if (org && organization(repo.value) !== org) repo.value = '';
    const byRepo = pulls.filter(pr => (!org || organization(pr.repo) === org) && (!repo.value || repo.value === pr.repo));
    const byAccount = pr => !account.value || account.value === pr.account;
    const byAuthor = pr => !author.value || author.value === pr.authorKey;
    if (!byRepo.some(byAccount)) account.value = '';
    if (!byRepo.some(pr => byAccount(pr) && byAuthor(pr))) author.value = '';
    return byRepo.filter(pr => byAccount(pr) && byAuthor(pr));
}

function scopeChoices(get, pulls, names, filtered) {
    const org = get('org').value;
    const repo = get('repo').value;
    const account = get('account').value;
    const author = get('author').value;
    const withinOrg = name => !org || organization(name) === org;
    const byRepo = pulls.filter(pr => withinOrg(pr.repo) && (!repo || repo === pr.repo));
    limitChoices(get('account'), byRepo.filter(pr => !author || author === pr.authorKey).map(pr => pr.account));
    limitChoices(get('author'), byRepo.filter(pr => !account || account === pr.account).map(pr => pr.authorKey));
    // Keep empty and unavailable repositories reachable from the default view.
    const choices = author || account || filtered
        ? pulls.filter(pr => (!author || author === pr.authorKey) && (!account || account === pr.account)).map(pr => pr.repo)
        : names;
    limitChoices(get('org'), choices.map(organization));
    limitChoices(get('repo'), choices.filter(withinOrg));
}

function filteredPulls(get, scope) {
    const state = get('state').value;
    const review = get('review').value;
    const ci = get('ci').value;
    const q = get('q').value.trim().toLowerCase();
    const hits = scope.filter(pr => pr.search.includes(q));
    // Evaluate each menu against the other filters so the current choice can be changed.
    for (const id of ['state', 'review']) {
        const choices = Array.from(get(id).options, option => option.value);
        limitChoices(get(id), choices.filter(value => hits.some(pr => id === 'state'
            ? matches(pr, value, review, ci) : matches(pr, state, value, ci))));
    }
    limitChoices(get('ci'), hits.filter(pr => matches(pr, state, review)).map(pr => pr.ci));
    return hits.filter(pr => matches(pr, state, review, ci));
}

function initialize(root, caches, metadata, historyData) {
    const get = id => root.querySelector('#' + id);
    const now = Math.floor(Date.parse(metadata.updated_at) / 1000) * 1000;
    const repos = Object.keys(caches).filter(repo => caches[repo]);
    if (!repos.length) {
        get('loading').textContent = 'No pull request snapshots are available.';
        return;
    }
    const lifetime = lifetimeCounts(historyData, metadata, get('notices'), now, repos);
    showSnapshot(root, caches, metadata, now);
    const authors = indexAuthors(repos, caches);
    const pulls = repos.flatMap(repo => caches[repo].pull_requests.map(pr => normalize(pr, repo, lifetime, authors)));
    populate(get('org'), Object.keys(caches).map(organization));
    populate(get('repo'), Object.keys(caches));
    for (const [key, author] of [...authors].sort(([, a], [, b]) => COLLATOR.compare(a.name, b.name))) {
        get('author').add(new Option(author.name, key));
    }

    // The selected view determines both the column headers and the data cells.
    const table = document.createElement('table');
    table.createTHead().insertRow();
    table.createTBody();
    get('results').querySelector('.table-responsive').append(table);

    const defaults = {state: 'open', days: '90'};
    const params = new URLSearchParams(location.search);
    const controls = Array.from(root.querySelectorAll('select, input'));
    for (const input of controls) {
        const value = params.get(input.id);
        if (value && (input.id === 'q' || Array.from(input.options).some(o => o.value === value))) input.value = value;
    }
    const tabs = Array.from(get('views').children);
    let view = tabs.find(tab => tab.dataset.view === params.get('view'))?.dataset.view || 'pulls';
    let sort;
    let scope;
    let period;
    let totals;
    let repositories;

    function syncSearch() {
        // Keep Jackal's clear-search control in sync with programmatic changes.
        get('q').dispatchEvent(new Event('input'));
    }

    function setView(next) {
        view = next;
        sort = null;
        get('results').querySelector('.table-responsive').scrollLeft = 0;
        render();
    }

    function select(key, value) {
        get(key).value = value;
        refreshScope();
    }

    function drill(metric, key, value) {
        const [, state, review = '', ci = ''] = METRICS[metric];
        get('state').value = state;
        get('review').value = review;
        get('ci').value = ci;
        get('q').value = '';
        if (key) get(key).value = value;
        view = 'pulls';
        sort = null;
        refreshScope();
        syncSearch();
        get('results').querySelector('.table-responsive').scrollLeft = 0;
    }

    function writeFilters() {
        const url = new URL(location.href);
        for (const input of controls) {
            const value = input.value;
            const initial = defaults[input.id] || '';
            if (value === initial) url.searchParams.delete(input.id);
            else url.searchParams.set(input.id, value);
        }
        if (view === 'pulls') url.searchParams.delete('view');
        else url.searchParams.set('view', view);
        history.replaceState(null, '', url);
    }

    function refreshScope() {
        const org = get('org').value;
        const withinOrg = repo => !org || organization(repo) === org;
        const cutoff = now - Number(get('days').value) * DAY;
        period = pulls.map(pr => inPeriod(pr, cutoff)).filter(Boolean);
        updateAges(period, Date.now());
        scope = filterScope(get, period);
        const repo = get('repo').value;
        repositories = repos.filter(name => withinOrg(name) && (!repo || name === repo));
        get('unavailable').hidden = repositories.length > 0;
        for (const selector of ['totals', 'views', 'explore']) get(selector).hidden = repositories.length === 0;
        totals = summarize(scope);
        for (const button of get('totals').children) {
            button.querySelector('strong').textContent = totals[button.dataset.metric];
        }
        if (view === 'authors' && !repo && sort?.key === 'repoMerges') sort = null;
        if (sort) sort.page = 0;
        render();
    }

    function onSort(key) {
        const initialDirection = ['title', 'name', 'author', 'repo', 'status', 'review', 'ci'].includes(key) ? 1 : -1;
        const direction = key === sort.key ? -sort.direction : initialDirection;
        sort = {key, direction, page: 0};
        render();
    }

    function render() {
        writeFilters();
        const state = get('state').value;
        const review = get('review').value;
        const ci = get('ci').value;
        const q = get('q').value.trim().toLowerCase();
        const days = get('days').value;
        const isPulls = view === 'pulls';
        const options = isPulls ? period.filter(pr => matches(pr, state, review, ci) && pr.search.includes(q)) : period;
        scopeChoices(get, options, Object.keys(caches), isPulls && (q || review || ci || state !== 'open'));
        for (const tab of tabs) tab.setAttribute('aria-pressed', tab.dataset.view === view);
        for (const button of get('totals').children) {
            const [, s, r = '', c = ''] = METRICS[button.dataset.metric];
            button.setAttribute('aria-pressed', view === 'pulls' && !q && state === s && review === r && ci === c);
        }
        get('filters').hidden = view !== 'pulls';
        get('activity').hidden = view !== 'activity';
        get('results').hidden = view === 'activity';
        if (view === 'activity') {
            renderActivity(get('activity'), scope, totals, days, drill, now);
            return;
        }
        const key = view === 'authors' ? 'author' : 'repo';
        const columns = isPulls ? pullColumns(select) : groupColumns(key, days, select, drill, get('repo').value);
        const repoGroups = get('account').value || get('author').value ? [] : repositories;
        const rows = isPulls
            ? filteredPulls(get, scope)
            : groupRows(scope, key, repoGroups);
        sort ??= {key: isPulls ? 'updated' : 'open', direction: -1, page: 0};
        renderTable(get('results'), columns, rows, sort, onSort, view);
    }

    for (const input of controls) {
        input.addEventListener(input.id === 'q' ? 'input' : 'change', event => {
            if (input.id === 'q' && !event.bubbles) return;
            if (input.closest('.scope')) refreshScope();
            else {
                sort.page = 0;
                render();
            }
        });
    }
    for (const button of get('totals').children) button.addEventListener('click', () => drill(button.dataset.metric));
    for (const tab of tabs) tab.addEventListener('click', () => setView(tab.dataset.view));
    get('reset').addEventListener('click', () => {
        for (const input of controls) input.value = defaults[input.id] || '';
        sort = null;
        view = 'pulls';
        refreshScope();
        syncSearch();
        get('results').querySelector('.table-responsive').scrollLeft = 0;
    });
    get('prev').addEventListener('click', () => { sort.page--; render(); });
    get('next').addEventListener('click', () => { sort.page++; render(); });
    get('loading').hidden = true;
    get('report').hidden = false;
    refreshScope();
    syncSearch();
    updateClocks(root, now, Date.now());
    globalThis.setInterval(() => {
        const current = Date.now();
        updateClocks(root, now, current);
        // Most ticks only change the visible clocks. Keep pagination and focus intact.
        const changed = updateAges(period, current);
        if (changed || sort?.key === 'age') render();
    }, MINUTE);
    globalThis.addEventListener('scroll', () => pinHeader(table), {passive: true});
    globalThis.addEventListener('resize', () => pinHeader(table));
    // Plotly copies the resolved theme colors when it draws the chart.
    const themeObserver = new MutationObserver(() => {
        if (view === 'activity' && root.isConnected) renderTrend(get('activity'), scope, get('days').value, now);
    });
    themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
}

async function loadReport() {
    const root = document.getElementById('metrics');
    try {
        const data = await Promise.all(['pr_metrics.json', 'metadata.json', 'pr_authors.json'].map(async file => {
            const response = await fetch(root.dataset.source + file);
            if (!response.ok) throw new Error(response.statusText);
            return response.json();
        }));
        initialize(root, ...data);
    } catch {
        root.querySelector('#loading').textContent = 'Unable to load pull request data. Please reload to try again.';
    }
}

document.addEventListener('DOMContentLoaded', loadReport);

/* istanbul ignore next */
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { initialize, loadReport, compare, duration };
}
