'use strict';

globalThis.showRefreshStatus = function (metadata) {
    const status = document.getElementById('refresh-status');
    const built = new Date(Date.parse(metadata.updated_at));
    if (!status || !Number.isFinite(built.getTime())) return;

    const minute = 60000;
    const day = 1440 * minute;
    const snapshot = status.querySelector('#snapshot');
    const elapsed = status.querySelector('#elapsed');
    const estimate = status.querySelector('#estimate');
    const schedule = metadata.scheduled_run_minutes_utc;

    snapshot.dateTime = built.toISOString();
    snapshot.textContent = 'Built ' + snapshot.dateTime.slice(0, 16).replace('T', ' ') + ' UTC';
    estimate.hidden = !schedule?.length;

    function update() {
        const now = Date.now();
        const minutes = Math.floor((now - built) / minute);
        const hours = Math.floor(minutes / 60);
        if (minutes < 1) elapsed.textContent = 'just now';
        else if (minutes < 60) elapsed.textContent = `${minutes} min ago`;
        else elapsed.textContent = `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;

        if (!estimate.hidden) {
            const midnight = Math.floor(now / day) * day;
            const nextMinute = schedule.find(slot => midnight + slot * minute > now) ?? (1440 + schedule[0]);
            const next = new Date(midnight + nextMinute * minute);
            estimate.dateTime = next.toISOString();
            estimate.textContent = 'Next scheduled run · ' + next.toLocaleString(undefined, {
                weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
            });
        }
    }

    update();
    status.hidden = false;
    globalThis.setInterval(update, minute);
};
