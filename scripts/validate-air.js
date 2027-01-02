'use strict';

// Validate the proposed file with the same schema and cross-field checks as the page.
// This checks the report structure. Publishers must separately verify public visibility.
const { readFileSync } = require('node:fs');
const { validRegistry, validReport } = require('../gh-pages-template/assets/js/air-report');
const schema = require('../gh-pages-template/assets/air.schema.json');

const [, , worker, file] = process.argv;
try {
    const input = JSON.parse(readFileSync(file, 'utf8'));
    const valid = worker === '--registry' ? validRegistry(input) : validReport(input, worker, schema);
    if (!valid) throw new Error('Report does not match the AIR v1 contract or worker ID.');
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
