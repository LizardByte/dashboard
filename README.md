<div align="center">
  <img
    src="https://raw.githubusercontent.com/LizardByte/.github/refs/heads/master/branding/logos/logo.svg"
    alt="LizardByte icon"
    width="256"
  />
  <h1 align="center">dashboard</h1>
  <h4 align="center">LizardByte developer dashboard.</h4>
</div>

<div align="center">
  <a href="https://github.com/LizardByte/dashboard/actions/workflows/update-pages.yml?query=branch%3Amaster"><img src="https://img.shields.io/github/actions/workflow/status/lizardbyte/dashboard/update-pages.yml.svg?branch=master&label=build&logo=github&style=for-the-badge" alt="Build"></a>
  <a href="https://codecov.io/gh/LizardByte/dashboard"><img src="https://img.shields.io/endpoint.svg?url=https%3A%2F%2Fapp.lizardbyte.dev%2Fdashboard%2Fshields%2Fcodecov%2Fdashboard.json&style=for-the-badge&logo=codecov" alt="Codecov"></a>
  <a href="https://sonarcloud.io/project/overview?id=LizardByte_dashboard"><img src="https://img.shields.io/sonar/quality_gate/LizardByte_dashboard.svg?server=https%3A%2F%2Fsonarcloud.io&style=for-the-badge&logo=sonarqubecloud&label=sonarcloud" alt="SonarCloud"></a>
</div>

## Overview

A dashboard for viewing LizardByte repository data inside a Jekyll static site.

## Organizations and repository identity

The collector discovers public repositories from the shared
[organizations.json](https://github.com/LizardByte/.github/blob/master/organizations.json)
registry. Add organizations there; dashboard has no separate organization list.
Charts, PR links, and PR metrics use each repository's current `owner/name`, and the
dashboard can show all organizations together or filter to one organization.
Chart labels show the repository name, adding the owner on a second line for duplicate names;
hover details include the full repository identity.
Archived repositories remain in the raw inventory but are excluded from active metrics.

The published `github/repos.json` remains the raw repository catalog. Each record adds
`dashboard_key`, `dashboard_aliases`, and `dashboard_paths` for its banner, small banner,
and coverage badge. Consumers should use the supplied paths rather than constructing
them from the repository's current name or owner.

`github/catalog.json` is generated state, keyed by GitHub's persistent repository ID.
On the first run, it restores existing storage keys from the published `github/repos.json`.
Those keys stay unchanged across transfers and renames, preserving banner URLs, star and
coverage history, commit activity, and PR caches. New repositories use `owner/name` storage
keys, keeping repositories with the same name in different orgs separate. Old PR report URLs
redirect to the repository filter on the shared page. Coverage points from destination Codecov projects
are merged into the existing series by timestamp.

The build regenerates Codecov badge URLs using current repository names and cached coverage data.
Existing flat badge paths follow renames when the new name is unique. Repositories with
owner-qualified paths and renamed repositories with conflicting names use the current `owner/name`.
After a rename, look up the new URL in `dashboard_paths.coverage_badge`.

The Update workflow restores `github`, `codecov`, `readthedocs`, and `azure` data from
the `database` branch before collecting. Until the first production snapshot exists, it reads
the last `gh-pages` deployment. Each production build saves the updated caches and identity
catalog to `database` before deploying the site directly through GitHub Actions. Pull requests
read the same history without writing to either branch. Other services and Azure collection
settings are independent of the org registry.

GitHub and Codecov collections run separately for each organization. If an organization cannot
be refreshed, its available cache remains published and the dashboard shows a collection notice.
Repositories without Codecov uploads are skipped until Codecov reports them active; an organization
with no coverage uploads is not treated as a collection failure.
Registry outages use the last successful organization list; a first run without a valid registry fails.
`metadata.json` reports registry freshness and per-organization collection status.
Both dashboard pages show when the snapshot was built, its age, and the next scheduled
Update workflow start in your local time zone. The schedule comes from the workflow's UTC cron.
A new snapshot becomes available after GitHub Actions publishes it. Reload the page to fetch it.
The existing `GITHUB_TOKEN` and `CODECOV_TOKEN` collector credentials need access to the desired
organizations; the workflow supplies these from `GH_BOT_TOKEN` (or `GITHUB_TOKEN`) and
`CODECOV_API_TOKEN`, respectively. Read the Docs projects are matched by full GitHub identity,
including saved pre-transfer URLs.

## Pull request metrics

The [PR dashboard](https://app.lizardbyte.dev/dashboard/pr-metrics/) has pull request, author,
repository and activity views. Pick an organization, repository, author or account type to narrow
all four views. The URL preserves the selection. Click a backlog or activity count to inspect its
PRs, then use the PR title or CI status to open GitHub. Column headings sort the entire result
before pagination. The menus narrow as you select filters. In the pull request view they also
take the search text, state, review and CI filters into account.

Open PR ages and time since last activity update every minute. Completed PR ages stop at
merge or closure.

- The backlog includes every open PR in active public repositories outside the `package-manager`
  topic. Ready means open and out of draft. Needs review counts ready PRs with no submitted reviews,
  including PRs where GitHub requires review. A submitted comment counts as a review. The current
  decision takes precedence over earlier approvals. Without a decision, the most recent opinions
  from reviewers determine whether the PR has approval or requested changes.
- The CI icon shows the latest commit's combined result. The fraction counts successful check
  runs and commit statuses out of all reported checks, including pending, neutral and skipped
  ones. Hover over a status to read its meaning. Missing data, no checks and pending checks
  are separate states. Bot detection uses GitHub's account type and known automation accounts.
- Comments shows GitHub's total comment count. Closes links public issues the PR may close,
  including issues in other repositories. For more than 100 references, follow the PR link.
- History covers 7, 30, 90 or 365 days ending at the site build. Submitted, merged and closed
  use their respective event dates. Closed excludes merges. The merge rate divides merges by
  all completions. The Activity chart groups these events by UTC day, including partial days
  at the ends of the window. Lead times use merged PRs with a recorded event.
- The two all-time columns count merged PRs by GitHub account ID in the row's repository and in
  **all public repositories** across the registered organizations, including archived projects.
  Both counts include the current PR if merged. On the Authors view, select a repository to see
  its all-time column. A missing account or incomplete history shows a dash. Collection notices
  identify missing snapshots and those more than six hours older than the build.

The scheduled collector refreshes open PRs and reuses that snapshot for the main dashboard.
It refreshes completed PRs updated since the previous collection with a one-day overlap.
The first run builds a year of detail and a separate merged-PR index in `github/prAuthors`.
Later runs reconcile PR numbers against GitHub's merged count and publish only per-author
totals in `assets/data/pr_authors.json`. Dashboard visitors do not need a GitHub token.

## Auto Issue Resolver

[Auto Issue Resolver (AIR)](https://app.lizardbyte.dev/dashboard/air/) tracks an issue alongside
its pull request. The default order puts maintainer decisions and reviews first. Choose **Bot priority**
to see the worker's order. **Compare priorities** explains both sets of numbers. Select a row to inspect
failed checks, review evidence and tester replies. Review eligibility is independent of merge readiness.

### Worker reports

The page reads public JSON from the separate `air-data` branch of `LizardByte/dashboard` on each load.
Workers never need to rebuild Pages or write to `master` or the collector's `database` branch.
The registry at the root of `air-data` is named `workers.json`. For example, the following registers two workers.

```json
{"schemaVersion": 1, "workers": ["windows", "mac-mini"]}
```

Each ID names one file under `workers/`, such as `workers/windows.json` or `workers/mac-mini.json`.
To add another machine, give it a unique lowercase ID and display name and add its ID to the registry.
The name should identify the worker without disclosing a private hostname.

1. After each run, build a complete snapshot of that worker's tracked pairs, including archived PRs and
   issues without a PR. Follow the [v1 schema](gh-pages-template/assets/air.schema.json).
   Use ISO 8601 timestamps with offsets. Preserve the actual GitHub observation time in `githubCheckedAt`.
2. Verify both repositories and every linked source are public. Export only public facts and concise
   assessments. Exclude local notes, file paths, logs, secrets, private repositories and raw discussions.
   Schema validation alone cannot verify visibility.
3. Validate the proposed JSON using a trusted checkout of Dashboard. These checks require Node.js
   and no installed packages. Pass the JSON on standard input.

   ```sh
   node scripts/validate-air.js --registry < workers.json
   node scripts/validate-air.js windows < workers/windows.json
   node scripts/validate-air.js mac-mini < workers/mac-mini.json
   ```

4. Publish only the worker's own file to `air-data` using the current file SHA. On a concurrent edit,
   refresh and compare timestamps. Skip older snapshots. Preserve the previous file if collection,
   validation or publication fails. Verify the written content before reporting success.

### Reading the reports

- Use the original issue's repository, number, title and author even for cross-repository work.
  Set `issue.yours` for issues filed by the designated maintainer. Record the actual closing keyword,
  `Refs` for a reference, or `Unclear` when the relationship cannot be established.
- For open PRs, report merge status, CI and testing for the displayed head. Include every failed job in
  `ci.details`. Missing expected analyses belong in `ci.gap` outside the reported total.
  Use `Unverified` for uncertain causes. Retain negative and partial responses to testing requests.
- Keep open maintainer requests in `maintainer`. Use `review.stage` of `addressed` only with the prior
  review URL, the current head and a link to the update. Include `feedbackHead` for an older change request.
  Leave `nextStep` null to derive concurrent review and testing waits. Use `prioritySince` for a known
  wait start. Otherwise provide the relevant `priorityEvents` timestamps.
- A missing PR uses null for `pullRequest` and `intent`. Missing or archived PRs have null `ci`,
  `testing` and `maintainer` and omit `review`.
- For a merged `Refs` PR with an open issue, provide a public `nextStep` while follow-up is needed.
  This keeps the pair in Active and Issue follow-up without counting it as an open PR. Set
  `needsMaintainerDecision` for a closure decision. Clear the step when the work is covered, the
  issue closes or a successor task takes over. Keep the original pair in the snapshot.

The newest `reportedAt` wins for duplicate issue and PR pairs. GitHub may cache raw files for several minutes.
The page flags observations over two hours old and identifies cached or unavailable reports independently.
If no worker can be loaded, the page displays the problem without claiming the queue is empty.

## Combined GitHub stars badge

The dashboard publishes a [Shields.io endpoint badge](https://shields.io/badges/endpoint-badge) at
`https://app.lizardbyte.dev/dashboard/shields/github/stars.json`. It totals stars on public repositories
across the shared organization registry, including archived repositories and forks. Repository IDs prevent
transfers or cached aliases from counting a repository twice.

The existing Update workflow refreshes the count every three hours, using the same inventory as the dashboard
without additional GitHub requests. If an organization cannot be refreshed, its cached counts remain included.
If an organization has no available inventory, the badge shows `unavailable` rather than a partial total.

```markdown
[![GitHub stars across LizardByte organizations](https://img.shields.io/endpoint.svg?url=https%3A%2F%2Fapp.lizardbyte.dev%2Fdashboard%2Fshields%2Fgithub%2Fstars.json&logo=github&style=for-the-badge&cacheSeconds=3600)](https://app.lizardbyte.dev/dashboard/)
```

## Combined GitHub followers badge

The same workflow publishes `https://app.lizardbyte.dev/dashboard/shields/github/followers.json`.
It adds the follower counts GitHub reports for each organization in the shared registry.
An account that follows multiple organizations contributes once to each organization's count.
The collector reuses the last known count when a refresh fails. The badge displays `unavailable` if any
registered organization has yet to report a count.

## Azure code signing metrics

The optional Azure Code Signing section displays Artifact Signing (formerly Trusted Signing)
completed signing requests: UTC month-to-date and last-30-day totals, plus daily history.
Counts cover the entire signing account. Azure's standard `SignCompleted` metric does not include
repository, file, certificate profile, failure-rate, or signing-duration dimensions; these counts
are not billing records. Azure reporting can be delayed and the current day is incomplete.
Missing metric samples are not presented as confirmed zero usage.

Azure collection is currently paused by default while the signing account's Azure Monitor chart
has no reported counts. The collector and dashboard section remain available. Workflows make no
Azure requests unless the repository variable `DASHBOARD_AZURE_SIGNING_ENABLED` is set to `true`;
pull-request builds always use cached data. With no published Azure cache, the section and its
navigation link stay hidden.

### Collection costs

The collector refreshes the current UTC day and recent unsettled days, with a three-hour cache for
successful collections and no automatic retries. Any failed collection can be retried on the next
production or manual workflow run immediately. Each update also backfills at most seven missing
historical days, starting with the oldest dates in Azure's available 90-day window. Once a complete day has had two full
days of reporting grace and is fetched successfully, it is finalized and never fetched again.
Historical gaps are queried separately, so a backfill request never spans finalized days.
Finalized history is retained indefinitely in the `database` branch, without Azure storage.
Successfully queried days with no numeric samples remain unknown, rather than becoming zero;
partial month and 30-day totals are labeled while history fills in.
Queries use `SignCompleted`'s supported one-minute interval in the resource's default metric
namespace, then sum the samples into UTC days locally. Each bounded time window still uses one query.

The scheduled job runs eight times per day: one metric query per update when caught up, or at
most two while backfilling (at most 496 queries in a 31-day month for one account). Site visitors
read the generated JSON and never query Azure.
Pull-request builds use only the Azure data restored from the collector cache and make
no Azure API calls, even when signing secrets are available. Their preview displays cached counts
when available; without published Azure data, the section stays hidden.
No diagnostic settings, Azure Storage, Log Analytics, Event Hubs, custom metrics, or Azure alerts
are created or required.

Microsoft currently lists unlimited standard platform metric ingestion as free and the first
1,000,000 metric query API calls per month as included. This allowance is shared with other consumers
in the Azure subscription; exceeding it can incur charges. With no other monitoring consumers,
this collector's scheduled usage fits comfortably within the included allowance. Your existing
signing plan and any signature overage charges still apply independently of this dashboard.
See [Azure Monitor pricing](https://azure.microsoft.com/en-us/pricing/details/monitor/) and
[Artifact Signing's supported metric](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/supported-metrics/microsoft-codesigning-codesigningaccounts-metrics).

### Setup

1. Set the repository or organization secret `AZURE_SIGNING_RESOURCE_ID` to the full existing account ID:
   `/subscriptions/<subscription-id>/resourceGroups/<resource-group>/providers/Microsoft.CodeSigning/codeSigningAccounts/<account>`.
   In the Azure portal, open the signing account, select **Overview → JSON View**, and copy its **ID**.
   `AZURE_SIGNING_ACCOUNT` supplies only the final account name; it is not the full resource ID.
   `AZURE_SIGNING_CERT_PROFILE` is not needed for these account-wide metrics.
   The resource ID does not grant access by itself, but using a secret keeps the subscription and
   resource identifiers private and enables GitHub Actions log masking.
2. Make the secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, and `AZURE_CLIENT_SECRET` available to this
   repository. These are the same credential names used by the organization's signing workflows.
   The service principal needs read access to metrics on this account; **Monitoring Reader** scoped
   to the signing account supplies that permission. The signing role alone may not allow metric reads.
   In the signing account's **Access control (IAM)**, choose **Add role assignment → Monitoring Reader**.
   Select **User, group, or service principal**, then the app matching `AZURE_CLIENT_ID`.
3. In **Subscriptions → your subscription → Resource providers**, verify that `Microsoft.Insights`
   is **Registered**. If it is **NotRegistered**, select it and choose **Register**, then wait for
   registration to complete. This is an Azure Monitor prerequisite for exploring metrics;
   see [Microsoft's empty-chart troubleshooting guide](https://learn.microsoft.com/en-us/azure/azure-monitor/metrics/metrics-troubleshoot#chart-shows-no-data).
4. Once Azure Monitor shows `SignCompleted` counts for the account, set the repository Actions
   variable `DASHBOARD_AZURE_SIGNING_ENABLED` to `true` to enable collection. Leave it unset or set
   it to `false` to keep collection paused. Run the Update workflow or wait for its next scheduled run.

Local collection accepts the same names in the environment or ignored `.env` file.
Collection stays disabled and the section stays hidden until the resource ID is configured.
Only counts, dates, and collection status appear in the dashboard data; credentials and raw Azure
responses are never published. A failed window retains its previous data and does not discard other
successfully collected windows. A cache with `status: error` is eligible for immediate retry on the
next production or manual workflow run, even with existing history and a recent `attempted_at`.
Each run still makes at most two metric queries, with no retries within the run. Repeated runs while
the cache has an error status can therefore make additional queries beyond the scheduled monthly estimate.

If the section reports that metrics are unavailable, check the Update workflow's **Cat log** step.
The collector logs when it starts, whether it uses cached data, and the next eligible request time
in UTC. A fresh collection logs each query's time window, how many days have reported counts, and
the saved status and cache size.
Authentication failures report their HTTP status separately from metric request failures.
For a metrics HTTP 403, check the app's **Monitoring Reader** assignment on the signing account;
HTTP 400 indicates a rejected query, and HTTP 404 indicates the resource could not be found.
If requests succeed but all counts remain unknown, compare the account's `SignCompleted` chart in
Azure Monitor with the collected data, and verify the subscription's `Microsoft.Insights` registration.
Failure logs include HTTP status codes, exception types, and fixed categories for recognized query
errors, without raw responses, resource IDs, or credentials. A run within three hours of a successful
collection reuses the cache, even after a role assignment or other configuration change. An error
status logs that it is retrying without the three-hour wait.
For troubleshooting, setting `DASHBOARD_AZURE_SIGNING_DEBUG=true` also logs Azure's structured error
code and message with credentials, resource identifiers, GUIDs, and URLs redacted. This uses the
existing failed response and makes no additional API calls. Remove the setting after diagnosis.
Successful responses also log the number of samples and how many contain total or count fields,
without logging raw samples or dimension values.

## Testing

### Python unit tests

```bash
uv sync --locked
uv run --locked pytest
```

### JavaScript unit tests

```bash
npm ci --ignore-scripts
npm test
```

Both test suites enforce 100% coverage.
