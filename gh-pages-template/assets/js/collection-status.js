'use strict';

globalThis.dashboardCollection = {
    inventoryNotices(metadata) {
        const notices = [];
        if (metadata.registry_fresh === false) notices.push('The organization list could not be refreshed.');
        for (const org of metadata.organization_status || []) {
            if (['stale', 'unavailable'].includes(org.status)) {
                notices.push(`${org.name} · GitHub repository inventory ${org.status}`);
            }
        }
        return notices;
    },

    pullRequestNotices(caches, updatedAt) {
        const notices = [];
        const now = Date.parse(updatedAt);
        for (const [repo, cache] of Object.entries(caches)) {
            const collected = Date.parse(cache?.collected_at);
            if (cache && 'history_checkpoint' in cache) notices.push(`${repo} · completed PR history is incomplete`);
            if (!cache) notices.push(`${repo} · PR snapshot unavailable`);
            else if (!Number.isFinite(collected)) notices.push(`${repo} · PR collection time unknown`);
            else if (now - collected > 6 * 3600000) {
                const date = new Date(collected).toISOString().slice(0, 16).replace('T', ' ');
                notices.push(`${repo} · PRs last collected ${date} UTC`);
            }
        }
        return notices;
    },

    show(container, notices, logUrl) {
        const count = notices.length;
        container.hidden = count === 0;
        container.querySelector('summary').textContent = `Some data is stale or missing · ${count} ${count === 1 ? 'notice' : 'notices'}`;
        const list = container.querySelector('ul');
        list.replaceChildren(...notices.map(notice => {
            const item = document.createElement('li');
            item.textContent = notice;
            return item;
        }));
        const link = container.querySelector('a');
        link.hidden = !logUrl;
        if (logUrl) link.href = logUrl;
        else link.removeAttribute('href');
    },
};
