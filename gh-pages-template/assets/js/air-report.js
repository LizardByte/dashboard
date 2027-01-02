'use strict';

// This is the subset of JSON Schema used by the v1 report. The browser and the
// publisher use the same checks, including relationships between fields.
function matchesField(value, rule) {
    if (rule.enum) return rule.enum.includes(value);
    if (Array.isArray(rule.type) && value === null) return true;
    const type = Array.isArray(rule.type) ? rule.type[0] : rule.type;
    switch (type) {
        case 'object':
            return (
                value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                rule.required.every((key) => Object.hasOwn(value, key)) &&
                Object.entries(value).every(
                    ([key, child]) =>
                        Object.hasOwn(rule.properties, key) && matchesField(child, rule.properties[key]),
                )
            );
        case 'array':
            return Array.isArray(value) && value.every((item) => matchesField(item, rule.items));
        case 'integer':
            return Number.isSafeInteger(value) && value >= rule.minimum;
        case 'boolean':
            return typeof value === 'boolean';
        case 'string':
            if (typeof value !== 'string' || !value.trim()) return false;
            if (rule.format === 'date-time') {
                return (
                    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
                    Number.isFinite(Date.parse(value))
                );
            }
            return !rule.pattern || new RegExp(rule.pattern).test(value);
        default:
            return false;
    }
}

function consistentChecks({ counts, details, total, state, gap }) {
    if (Object.values(counts).reduce((a, b) => a + b, 0) !== total) return false;
    if (counts.failed !== details.filter((job) => job.status === 'failed').length) return false;
    if (state === 'Passing') {
        return counts.passed > 0 && !(counts.failed || counts.cancelled || counts.pending || counts.stale || gap);
    }
    return state === 'Failing' ? counts.failed > 0 : counts.failed === 0;
}

function consistentRecord({ pullRequest, ci, testing, intent, maintainer, review }) {
    if (!!pullRequest !== !!intent) return false;
    if (pullRequest?.state !== 'open') return !(ci || testing || maintainer || review);
    return (
        !!pullRequest.merge &&
        !!ci &&
        !!testing &&
        consistentChecks(ci) &&
        (testing.request === 'Sent') === !!testing.url &&
        (!testing.reply || !!testing.url)
    );
}

function validReport(report, id, schema) {
    return matchesField(report, schema) && report.machine.id === id && report.records.every(consistentRecord);
}

function validRegistry(registry) {
    if (registry?.schemaVersion !== 1 || !Array.isArray(registry.workers) || Object.keys(registry).length !== 2)
        return false;
    const ids = registry.workers;
    return (
        new Set(ids).size === ids.length &&
        ids.every((id) => typeof id === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id))
    );
}

/* istanbul ignore next */
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { validReport, validRegistry, matchesField };
}
