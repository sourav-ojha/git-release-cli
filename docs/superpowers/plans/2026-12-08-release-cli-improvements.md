# git-release-cli Improvements (items 1–11) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Execution method chosen by the user: implement tasks in sequence in this session; after each task a fresh sub-agent reviews that task's diff before the next starts. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make failed releases impossible after push, fix squash-dedup and timezone correctness, and add semver, publish, configurable/linked changelog, CI output and CHANGELOG.md writing.

**Architecture:** Keep the existing layering: `src/git/*` and `src/github/*` are thin CLI wrappers, `src/changelog/*` is pure, `src/release/*` orchestrates, `src/commands/*` adapts commander options. Every new check that can fail runs before the first mutation (branch creation). Config stays strict zod; JSON schema is regenerated from it.

**Tech Stack:** Node ≥20 ESM, commander 15, zod 4, conventional-commits-parser 7, vitest 5, `git` and `gh` CLIs (no shell, arg arrays only).

**Spec:** Improvement review from this session, items 1–11:
1. Preflight PR labels/reviewers/assignees before push. 2. Cap PR body at GitHub's 65,536-char limit. 3. Print exact cleanup commands on partial failure. 4. Squash dedup: stop dropping new commits whose subject repeats a released one. 5. Branch timestamp/title date timezone option (default stays `local`, per user decision). 6. Static `node:path` import in `release.js`. 7. Semver suggestion + `{version}` placeholder + `publish` (tag + GitHub release). 8. Configurable changelog (aliases, hidden types, headings, exclude patterns). 9. Commit and `#123` links in notes. 10. `--json`, `--notes-file`, config auto-discovery at repo root. 11. Optional CHANGELOG.md commit on the release branch.

## Global Constraints

- One local commit per task AFTER its sub-agent review passes (user decision); never push. Reviewer reads `git diff HEAD` (uncommitted = current task).
- Node `>=20`; no new runtime dependencies.
- Every external command goes through `GitClient` / `GitHubClient` with argument arrays; never `shell: true`.
- Any new failure condition must be raised before `createBranchAt` (step "create release branch") when it can be.
- Dry-run never mutates refs, remotes, working tree or HEAD (`tests/integration/release.test.js` "dry-run mutates nothing" must keep passing).
- Config changes: update `src/config/schema.js`, `src/config/defaults.js` (`STARTER_CONFIG`), `examples/release.config.json`, run `node scripts/generate-schema.js`; `tests/unit/config.test.js` already asserts example == starter and schema up to date.
- Each task updates README (relevant section) and adds a bullet under a new `## Unreleased` heading in `CHANGELOG.md`.
- Per-task gate: `npm run lint && npx vitest run` green.

## Review Focus

1. **Label case** — config `"Release"` vs repo label `release`: GitHub labels are case-insensitive; preflight must accept it (Task 1 test).
2. **Body exactly at limit / single huge line** — truncation must cut at a line boundary and still fit when one line alone exceeds the budget (Task 2 test).
3. **Same subject released then reintroduced** — `fix: typo` released in an earlier squash, new `fix: typo` committed later must stay in notes (Task 4 test).
4. **Version tag noise** — tags like `v1.2.3-rc.1`, `vfoo`, `release-1` must be ignored when computing latest version (Task 6 test).
5. **Remote URL shapes** — scp-style, `ssh://` with port, `https://user@`, trailing `.git`, local path → links only for web hosts (Task 9 test).

---

### Task 1: Preflight PR targets (item 1)

**Files:**
- Create: `src/github/preflight.js`
- Modify: `src/github/client.js`, `src/release/release-manager.js:64-78`, `tests/fixtures/fake-gh/gh`
- Test: `tests/unit/github.test.js`, `tests/integration/release.test.js`

**Interfaces:**
- Produces: `GitHubClient#listLabels(repo: string): Promise<string[]>` — `gh label list --repo R --json name --limit 1000`, returns names.
- Produces: `GitHubClient#isAssignable(repo: string, login: string): Promise<boolean>` — `gh api repos/R/assignees/LOGIN`; exit 0 → true; stderr matching `/HTTP 404/` → false; otherwise throw `GitHubError`.
- Produces: `assertPullRequestTargets(gh, { repo, labels, reviewers, assignees }): Promise<{ warnings: string[] }>` — throws ONE `GitHubError` listing every missing label and unassignable user (`Missing labels: a, b; unknown users: x`), hint `Create the labels (gh label create <name>) or fix pullRequest.* in the config.`. Label match case-insensitive. Reviewer containing `/` (team) → skipped with warning `Team reviewer "org/team" not verified.`. Assignee `@me` skipped silently.

- [ ] **Step 1: Failing unit tests** in `tests/unit/github.test.js`, `describe('assertPullRequestTargets')` with a `fakeGh` stub exposing `listLabels`/`isAssignable`:
  - `passes when labels exist case-insensitively` (`labels: ['Release']`, repo has `['release']`) → `{ warnings: [] }`.
  - `reports all missing labels and users in one error` → rejects with message matching `/Missing labels: bug, release/` and `/unknown users: ghost/`.
  - `skips team reviewers with a warning and @me assignees`.
  - `isAssignable` via real `GitHubClient` with injected `runner`: code 0 → true; `{code:1, stderr:'gh: Not Found (HTTP 404)'}` → false; `{code:1, stderr:'network'}` → throws.
- [ ] **Step 2:** `npx vitest run tests/unit/github.test.js` → FAIL (module missing).
- [ ] **Step 3: Implement** client methods + `src/github/preflight.js`. Extend fake gh: `label list` prints `$GH_FAKE_LABELS` (default `[{"name":"release"}]`); `api repos/*/assignees/<login>` exits 1 with `gh: Not Found (HTTP 404)` when login is in comma list `$GH_FAKE_MISSING_USERS`, else exit 0.
- [ ] **Step 4: Wire into `runRelease`** step `verify binaries and remote`: resolve repo in both modes (`ghRepo = await gh.resolveRepository()`), then `assertPullRequestTargets`; warnings → `notes`; in dry-run any failure → note `PR preflight would fail in a real run: <msg>` (existing pattern).
- [ ] **Step 5: Integration tests** in "GitHub pull requests" describe (add `GH_FAKE_LABELS`, `GH_FAKE_MISSING_USERS` to afterEach cleanup):
  - `stops before any mutation when a label is missing`: `GH_FAKE_LABELS='[]'` → rejects `/Missing labels: release/`, `err.step === 'verify binaries and remote'`, no `release/*` branch locally, nothing on remote.
  - `dry-run reports a failing preflight as a note`: same env, `dryRun: true` → resolves, `plan.notes` joined matches `/Missing labels/`.
- [ ] **Step 6:** `npm run lint && npx vitest run` → PASS. README "Safety model": add preflight bullet. CHANGELOG bullet.
- [ ] **Step 7:** sub-agent review → commit.

### Task 2: Cap PR body size (item 2)

**Files:**
- Modify: `src/release/release-summary.js:3-11`, `src/release/release-manager.js:167-174`
- Test: `tests/unit/changelog.test.js` (new `describe('buildPullRequestBody')`)

**Interfaces:**
- Produces: `export const MAX_PR_BODY = 60000;` (margin under GitHub's 65,536).
- Produces: `buildPullRequestBody({ branch, base, production, cutoff, commitCount, markdown }, { maxLength = MAX_PR_BODY } = {}): { body: string, truncated: boolean }` — header lines kept; markdown cut at a line boundary; when cut, append `\n\n_Release notes truncated: {omitted} of {total} lines omitted to fit GitHub's pull request size limit._`; result `body.length <= maxLength` always (if even the first markdown line does not fit, keep zero lines).

- [ ] **Step 1: Failing tests:** `returns the body untouched under the limit` (`truncated: false`); `truncates at a line boundary with a footer` (`maxLength: 400`, 50 lines × 20 chars → `body.length <= 400`, ends with footer, every kept line is a complete input line); `fits even when one line exceeds the budget` (single 1,000-char line, `maxLength: 300` → `length <= 300`, footer says `1 of 1 lines omitted`).
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement**; update `runRelease` to destructure `{ body, truncated }`; when truncated push note `PR description truncated to fit GitHub's limit; use --notes-file for the full notes.` (flag lands in Task 10; note text stays). `plan.notes`/result `notes` keep the full untruncated `markdown`.
- [ ] **Step 4:** `npm run lint && npx vitest run` → PASS. CHANGELOG bullet.
- [ ] **Step 5:** review → commit.

### Task 3: Cleanup commands on partial failure + static import (items 3, 6)

**Files:**
- Modify: `src/release/release-manager.js:240-250` (`annotate`), `src/commands/release.js:1,18`
- Test: `tests/integration/release.test.js` ("reports partial state when PR creation fails after push")

**Interfaces:**
- Produces: `annotate` pushes, after existing lines: `Delete the local branch: git branch -D <branch>` and, when pushed, `Delete the remote branch: git push <remote> --delete <branch>`. Final line stays `Nothing was rolled back or deleted. …`.

- [ ] **Step 1:** Extend the existing partial-state test: expect `partialState` to contain `git branch -D ${BRANCH}` and `git push origin --delete ${BRANCH}`. Add test `omits the remote delete command when push failed` — make push fail by pointing `origin` push URL at a missing path after fetch (`fx.git('remote','set-url','--push','origin', path.join(fx.root,'nope.git'))`) → contains `git branch -D`, not `--delete`, contains `NOT pushed`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** Implement; replace `(await import('node:path')).resolve` with a top-level `import path from 'node:path'`.
- [ ] **Step 4:** lint + tests PASS. README "Troubleshooting": partial state now prints cleanup commands. CHANGELOG bullet.
- [ ] **Step 5:** review → commit.

### Task 4: Accurate squash dedup (item 4)

**Files:**
- Create: `src/release/released-commits.js`
- Modify: `src/git/commits.js:42-55,80-84`, `src/release/release-manager.js:139-157,252-262`, `tests/fixtures/repo.js` (`commit` accepts `{ date }`)
- Test: `tests/unit/released-commits.test.js`, `tests/integration/release.test.js` (squash describe)

**Interfaces:**
- Produces: `listCommitsInRange` records gain `committedAt: number` (unix seconds, `%ct`).
- Produces: `listCommitMessages(git, from, to): Promise<{ message: string, committedAt: number }[]>` (replaces `listMessages`).
- Produces: `filterReleasedCommits(commits, productionCommits): { kept: object[], omitted: object[] }` — a commit is released iff its trimmed first line equals an unconsumed production line (bullet `* `/`- ` stripped, trimmed) from a production commit with `committedAt >= commit.committedAt`. Each production line is consumed at most once. Match commits oldest-first; `kept` preserves input order. Delete `releasedHeaders`.

- [ ] **Step 1: Failing unit tests:** `omits a commit listed in a later squash`; `keeps a commit committed after the squash that repeats a released subject`; `consumes each listed line once` (two dev `fix: typo` before squash listing it once → one kept); `ignores blank and non-matching lines`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** Implement; fixture `commit(message, cwd = work, { date } = {})` sets `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` when `date` given (ISO string).
- [ ] **Step 4: Integration test** `keeps a new commit that repeats an already-released subject`: dev `fix: typo` (date 2026-01-01), squash release (commit with `--date` and `GIT_COMMITTER_DATE` 2026-01-02 via env on `fx.git`… use a fixture helper `squashReleaseOfDev(subjects, date)`), new dev `fix: typo` (2026-01-03) → `plan.commitCount === 1`, body contains `Typo`.
- [ ] **Step 5:** lint + tests PASS (existing squash test still passes). README squash section: describe date-aware matching. CHANGELOG bullet.
- [ ] **Step 6:** review → commit.

### Task 5: Timezone for branch name and title date (item 5)

**Files:**
- Modify: `src/utils/date.js`, `src/release/release-branch.js:5-7`, `src/github/pull-request.js:8-11`, `src/release/release-manager.js:161-167`, `src/config/schema.js` (`releaseSchema`), `src/config/defaults.js`, `examples/release.config.json`, `schemas/release-config.schema.json`
- Test: `tests/unit/date-branch.test.js`, `tests/unit/github.test.js`, `tests/integration/*.test.js` (NOW)

**Interfaces:**
- Produces: config `release.timezone: 'utc' | 'local'`, default `'local'` (user decision: no behavior change).
- Produces: `formatTimestamp(date, format, { utc = false } = {})`, `formatLongDate(date, { utc = false } = {})`.
- Produces: `generateBranchName({ branchPrefix, branchTimestampFormat, timezone }, date)` and `renderTitle(template, { date, branch, commit, version, utc })` (`version` used from Task 6; pass-through now).

- [ ] **Step 1: Failing tests:** `formats in UTC` (`new Date(Date.UTC(2026,10,19,23,30,5))`, `{utc:true}` → `20261119-233005`); `long date in UTC across midnight`; `generateBranchName honours timezone`; config default `release.timezone === 'local'`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** Implement (use `getUTC*` when `utc`). Existing integration tests stay on local `NOW`.
- [ ] **Step 4:** Regenerate schema; update starter + example (`"timezone": "local"`); lint + tests PASS. README config reference row (recommend `utc` for CI). CHANGELOG bullet.
- [ ] **Step 5:** review → commit.

### Task 6: Semver suggestion and `{version}` (item 7a)

**Files:**
- Create: `src/release/version.js`
- Modify: `src/config/schema.js` (`TITLE_PLACEHOLDERS`, `releaseSchema`), defaults/example/schema json, `src/release/release-manager.js`, `src/release/release-summary.js` (plan line + body marker), `src/github/pull-request.js` (`renderTitle` regex)
- Test: `tests/unit/version.test.js`, `tests/integration/release.test.js`

**Interfaces:**
- Produces config: `release.tagPrefix` (string, default `'v'`, may be `''`, regex `^[A-Za-z0-9._/-]*$`), `release.initialVersion` (semver `X.Y.Z`, default `'0.1.0'`).
- Produces: `parseSemver(text): { major, minor, patch } | null` — strict `^\d+\.\d+\.\d+$`.
- Produces: `latestVersionTag(git, ref, tagPrefix): Promise<{ tag: string, version: string } | null>` — `git tag --merged <ref> --list <prefix>*`, strip prefix, keep only strict semver, highest wins.
- Produces: `bumpFor(parsedCommits): 'major' | 'minor' | 'patch' | null` — any `breaking` → major; any `type === 'feat'` → minor; non-empty → patch; empty → null.
- Produces: `nextVersion(current: string | null, bump, initialVersion): string` — no current → `initialVersion`; else standard bump with lower parts reset.
- Produces: `runRelease` result and `plan` gain `version: { previous: string|null, next: string, bump, tag: string }` (`tag = tagPrefix + next`). Plan line: `  Version:     <prev tag or (none)> -> <tag> (<bump or initial>)`. PR body first line: `<!-- release-cli:version=<next> -->`, then existing lines plus `Version: \`<tag>\``.
- Produces: `VERSION_MARKER = /<!-- release-cli:version=(\d+\.\d+\.\d+) -->/` exported from `version.js`, plus `parseVersionMarker(body): string | null`.

- [ ] **Step 1: Failing unit tests:** semver parse rejects `1.2`, `1.2.3-rc.1`, `v1.2.3`; `bumpFor` cases; `nextVersion('1.4.2','minor')==='1.5.0'`, `('1.4.2','major')==='2.0.0'`, `(null,'patch','0.1.0')==='0.1.0'`; `parseVersionMarker` round-trip; `renderTitle('Release {version}', { …, version: 'v1.2.0' })`.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3:** Implement; `latestVersionTag` reads `prodRef`.
- [ ] **Step 4: Integration tests:** `suggests a minor bump from the latest production tag` — tag `v1.2.3` on `main` and push tags, dev `feat: x` → `result.plan.version` `{ previous: '1.2.3', next: '1.3.0', bump: 'minor', tag: 'v1.3.0' }`, body contains marker `version=1.3.0`; `ignores non-semver tags` — tags `v2.0.0-rc.1`, `vfoo` only → `previous: null, next: '0.1.0'`.
- [ ] **Step 5:** schema regen, starter/example, lint + tests PASS. README: Versioning section + `{version}` placeholder. CHANGELOG bullet.
- [ ] **Step 6:** review → commit.

### Task 7: `publish` command — tag + GitHub release (item 7b)

**Files:**
- Create: `src/release/publish-manager.js`, `src/commands/publish.js`
- Modify: `src/cli.js`, `src/github/client.js` or `src/github/pull-request.js` (PR lookup), `src/git/branches.js` (tag helpers), `src/index.js`, `tests/fixtures/fake-gh/gh`
- Test: `tests/integration/publish.test.js`, `tests/integration/cli.test.js`

**Interfaces:**
- Consumes: `parseVersionMarker` (Task 6), `config.release.tagPrefix`, `assertRemoteExists`, `fetchRemote`, `resolveRefSha`, `isAncestor`.
- Produces: `findMergedReleasePullRequest(gh, { repo, base, branchPrefix, number? }): Promise<{ number, url, headRefName, mergeCommit: { oid }, body }>` — with `number`: `gh pr view N --repo R --json number,url,state,headRefName,baseRefName,mergeCommit,body`, require `state === 'MERGED'` and base match; without: `gh pr list --repo R --state merged --base <base> --json number,url,headRefName,baseRefName,mergeCommit,mergedAt,body --limit 30`, filter `headRefName.startsWith(branchPrefix + '/')`, newest `mergedAt`. None → `GitHubError('No merged release pull request found …')`.
- Produces: `remoteTagSha(git, remote, tag): Promise<string|null>` (`ls-remote --tags`), `localTagExists(git, tag)`, `createAnnotatedTag(git, tag, sha, message)`, `pushTag(git, remote, tag)` (`refs/tags/T:refs/tags/T`, never force).
- Produces: `runPublish({ config, cwd, pr, logger, confirm, yes, runner, github }): Promise<{ dryRun, tag, sha, pullRequest, releaseUrl }>` — steps: verify repo → gh installed/auth/repo → fetch (real run) → find PR → marker → `sha = mergeCommit.oid` must resolve locally and be ancestor of `<remote>/<production>` → tag free locally and remotely → print plan → dry-run stop → confirm → tag → push → `gh release create T --repo R --verify-tag --title T --notes-file <tmp>` (notes = body with marker line removed). Failures after tagging annotate partial state with `git tag -d T` / `git push <remote> --delete refs/tags/T` commands (Task 3 style).
- Produces CLI: `release-cli publish [--config <path>] [--pr <number>] [--dry-run|--no-dry-run] [-y] [-C <path>] [--verbose]`.

- [ ] **Step 1: Fake gh:** `pr view` prints `$GH_FAKE_PR_VIEW`; `release create` logs args and prints `https://github.com/acme/widgets/releases/tag/<tag>`.
- [ ] **Step 2: Failing integration tests** (`tests/integration/publish.test.js`; fixture: dev `feat: x`, `git switch main && git merge --no-ff dev` push → merge sha; `GH_FAKE_PR_LIST` with `{number:5, headRefName:'release/20261119-103000', baseRefName:'main', mergeCommit:{oid:sha}, mergedAt:'2026-11-20T00:00:00Z', body:'<!-- release-cli:version=1.3.0 -->\nnotes'}`):
  - `tags the merge commit and creates a GitHub release` → remote `refs/tags/v1.3.0^{commit}` equals sha; `release create` args contain `v1.3.0`, `--verify-tag`; notes file excludes marker.
  - `dry-run creates no tag`; `refuses when the tag already exists on the remote`; `refuses a PR body without a version marker`; `--pr picks a specific PR via gh pr view`.
- [ ] **Step 3:** run → FAIL. **Step 4:** Implement. **Step 5:** CLI test `publish --help lists --pr`. 
- [ ] **Step 6:** lint + tests PASS. README: `publish` command reference + workflow step. CHANGELOG bullet.
- [ ] **Step 7:** review → commit.

### Task 8: Configurable changelog (item 8)

**Files:**
- Modify: `src/config/schema.js` (`changelogSchema`), defaults/example/schema json, `src/constants/categories.js`, `src/changelog/categorizer.js`, `src/changelog/generator.js`, `src/release/release-manager.js` (pass options, note excluded count; version bump uses non-excluded commits incl. hidden)
- Test: `tests/unit/changelog.test.js`, `tests/unit/config.test.js`

**Interfaces:**
- Produces config (`changelog`): `exclude: string[]` (regex sources; must compile — zod refine with `new RegExp`), `hiddenTypes: string[]`, `headings: partialRecord(categoryKey, string 1–100)`, `typeAliases: record(type string, categoryKey excluding 'breaking')`. All default empty. Use `z.partialRecord` for `headings` (zod 4 `z.record(z.enum)` is exhaustive).
- Produces: `categoryKeyForType(type, aliases = {})`; `categorize(commits, { typeAliases, headings } = {})`.
- Produces: `generateChangelog(rawCommits, { includeAuthors, exclude = [], hiddenTypes = [], headings = {}, typeAliases = {}, repoUrl } = {}): { markdown, sections, commits, excluded: number }` — `exclude` tested against the header (first line); excluded commits are dropped entirely (not in `commits`). Hidden: category key of a non-breaking commit in `hiddenTypes` (match by raw type OR resolved key) → left out of `sections`/`markdown` but kept in `commits`. Breaking commits are never hidden.

- [ ] **Step 1: Failing tests:** `maps aliased types into an existing section` (`feature` → `feat`); `renames a heading`; `hides types but never breaking ones` (`chore!: drop node 18` still under Breaking with `hiddenTypes:['chore']`); `excludes by header regex and reports the count`; config: `rejects an invalid exclude regex`, `rejects unknown heading keys`.
- [ ] **Step 2:** run → FAIL. **Step 3:** Implement; release-manager passes `config.changelog`; note `N commit(s) excluded by changelog.exclude.` when >0; `commitCount` = kept non-excluded commits; empty-range check uses non-excluded count.
- [ ] **Step 4:** schema regen, starter/example (add empty defaults), lint + tests PASS. README "Changelog categories": document options. CHANGELOG bullet.
- [ ] **Step 5:** review → commit.

### Task 9: Links in release notes (item 9)

**Files:**
- Create: `src/git/remote-url.js`
- Modify: `src/git/repository.js` (`assertRemoteExists` returns URL), `src/changelog/generator.js` (`formatItem`), `src/config/schema.js` (`changelog.links`), defaults/example/schema json, `src/release/release-manager.js`
- Test: `tests/unit/remote-url.test.js`, `tests/unit/changelog.test.js`

**Interfaces:**
- Produces: `webUrlFromRemote(url: string): string | null` — `git@host:o/r(.git)` / `ssh://[user@]host[:port]/o/r(.git)` / `https://[user[:pw]@]host[:port]/o/r(.git)` → `https://host/o/r` (drop port and credentials, strip `.git` and trailing `/`); anything else (local path, `file://`) → null.
- Produces: `assertRemoteExists(git, remote): Promise<string>` (remote URL).
- Produces config `changelog.links: boolean` default `true`. Generator option `repoUrl` (null → current output unchanged): hash → `[abc1234](<repoUrl>/commit/<fullHash>)`; in subject, `#123` preceded by start/space/`(` → `[#123](<repoUrl>/issues/123)`.

- [ ] **Step 1: Failing tests:** remote-url table covering the five shapes in Review Focus #5; generator `links hashes and issue refs when repoUrl is set` (subject `fix: crash (#42)` → contains `[#42](https://github.com/o/r/issues/42)` and `[abc1234](https://github.com/o/r/commit/<hash>)`); `leaves output unchanged without repoUrl`; `does not link #123 inside a word` (`abc#12`).
- [ ] **Step 2:** run → FAIL. **Step 3:** Implement and wire (`repoUrl = config.changelog.links ? webUrlFromRemote(url) : null`).
- [ ] **Step 4:** schema regen, starter/example, lint + tests PASS (fixtures use local remotes → unchanged). README + CHANGELOG.
- [ ] **Step 5:** review → commit.

### Task 10: `--json`, `--notes-file`, config discovery (item 10)

**Files:**
- Create: `src/config/discover.js`
- Modify: `src/cli.js`, `src/commands/release.js`, `src/commands/config.js`, `src/commands/publish.js`, `src/config/loader.js` (doc comment), `src/utils/logger.js` (no change expected; logger `out` set to stderr in JSON mode)
- Test: `tests/integration/cli.test.js`, `tests/unit/config.test.js`

**Interfaces:**
- Decision (user): discovery looks ONLY at the repo root; outside a repo `--config` stays required.
- Produces: `discoverConfigPath({ cwd, runner }): Promise<string>` — repo root via `git rev-parse --show-toplevel` from `cwd`; if `<root>/release.config.json` exists return it; otherwise throw the existing `ConfigError` (`No configuration file given (--config is required).`, hint adds `or add release.config.json at the repository root`). Never looks in other directories.
- Produces: `--config` becomes optional on `release`, `config`, `publish`; discovery uses `--cwd` when given. Log `Using configuration <path>` via `logger.step`.
- Produces: `--json` on `release` and `publish`: logger created with `out: process.stderr`; on success stdout gets exactly one line `JSON.stringify(toJsonResult(result))`; on error stdout gets `{"ok":false,"error":msg,"step":…,"partialState":[…]}` and exit code unchanged. Release JSON: `{ ok: true, dryRun, branch, cutoff, commitCount, version, title, pushed, pullRequest, notesFile }`; publish JSON: `{ ok: true, dryRun, tag, sha, pullRequestUrl, releaseUrl }`.
- Produces: `--notes-file <path>` on `release`: writes full untruncated notes markdown (resolved from invocation cwd) in dry-run and real runs, after the plan is built and before confirmation.

- [ ] **Step 1: Failing CLI tests:** `discovers release.config.json at the repository root` (write file in `fx.work`, run without `--config` from `fx.work/sub`… create dir); keep `requires --config …` test (non-repo dir) passing; `--json prints one JSON object on stdout` (`JSON.parse(stdout)` has `ok:true, dryRun:true, branch:/^release\//`, stderr contains `RELEASE PLAN`); `--json on failure prints ok:false and exits 2` (invalid config); `--notes-file writes full notes` (file contains `## Features`).
- [ ] **Step 2:** run → FAIL. **Step 3:** Implement. **Step 4:** lint + tests PASS. README command reference + CI usage example (GitHub Actions snippet). CHANGELOG bullet.
- [ ] **Step 5:** review → commit.

### Task 11: Optional CHANGELOG.md commit on the release branch (item 11)

**Files:**
- Create: `src/release/changelog-file.js`
- Modify: `src/git/client.js` (`tryExec`/`exec` accept `env` merged over `GIT_ENV`), `src/config/schema.js` (`changelog.file`), defaults/example/schema json, `src/release/release-manager.js` (create commit before branch; branch/push checks use `head`), `src/release/release-summary.js` (planned op + plan line)
- Test: `tests/unit/changelog-file.test.js`, `tests/integration/release.test.js`

**Interfaces:**
- Produces config `changelog.file: string | null` default `null` (user decision: build it, off by default) — relative path, no `..` segment, not absolute, no leading `-`.
- Produces: `insertSection(existing: string | null, section: string): string` — null → `# Changelog\n\n${section}`; existing starting with an H1 line → insert after that line and following blank lines; else prepend. Exactly one blank line between section and following content.
- Produces: `formatSection({ tag, date, utc, markdown }): string` → `## <tag> — YYYY-MM-DD\n\n<markdown>\n`.
- Produces: `createChangelogCommit(git, { parent, path, content, message }): Promise<string>` — temp index (`GIT_INDEX_FILE` in `mkdtemp` dir, removed in `finally`): `read-tree <parent>`, `hash-object -w --stdin` (content as input), keep existing mode from `ls-tree <parent> -- <path>` else `100644`, `update-index --add --cacheinfo <mode>,<blob>,<path>`, `write-tree`, `commit-tree <tree> -p <parent> -m <message>`. Working tree, index and HEAD untouched.
- Produces: commit message `chore(release): <tag>`; `runRelease` result gains `head` (release branch tip; equals `cutoff` when no file). Plan note when file set: `After merging, merge <production> back into <base>: the release commit exists only on <production>, and the next release requires it in <base>.`

- [ ] **Step 1: Failing unit tests** for `insertSection` (null, with H1, without H1) and `formatSection`.
- [ ] **Step 2: Failing integration tests:** `adds a CHANGELOG commit on top of the cutoff` → `rev-parse ${BRANCH}^` equals cutoff, `git show ${BRANCH}:CHANGELOG.md` contains `## v0.1.0` and `Big thing`, remote branch equals `head`, `git status --porcelain` empty, HEAD still `dev`, `dev` unchanged; `dry-run with changelog.file mutates nothing` (snapshot equal); `preserves existing CHANGELOG content below the new section`.
- [ ] **Step 3:** run → FAIL. **Step 4:** Implement. **Step 5:** schema regen, starter/example (`"file": null`), lint + tests PASS. README: option + back-merge requirement in Release workflow. CHANGELOG bullet.
- [ ] **Step 6:** review → commit.

### Final: whole-branch review

- [ ] `npm run lint && npx vitest run && npm pack --dry-run` green.
- [ ] One fresh sub-agent reviews `git diff main...HEAD` for cross-task consistency.
