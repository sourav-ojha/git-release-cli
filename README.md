# @souravojha/git-release-cli

Reusable CLI that prepares production releases from Git history: it cuts a timestamped release branch at an exact commit, generates categorized release notes from Conventional Commits, pushes the branch and opens a GitHub Pull Request against your production branch.

The **release engine** is generic; each project only supplies a small JSON **configuration** file, which can live anywhere (even outside the repository).

## Installation

```bash
npm install -g @souravojha/git-release-cli
```

Provides the `release-cli` command.

## Prerequisites

- Node.js 20+
- Git
- [GitHub CLI](https://cli.github.com) (`gh`), only needed when creating pull requests and for `publish`. `publish` needs `gh` 2.21 or later; `release` checks labels with `gh` 2.10 or later and only warns on older versions.
- An authenticated `gh` session:

```bash
gh auth login
```

The tool never reads or stores GitHub tokens; authentication is entirely delegated to `gh`.

## Quick start

```bash
release-cli init                                          # writes release.config.json (dry-run enabled)
git add release.config.json && git commit -m "chore: add release config"   # a release needs a clean working tree
gh label create release                                   # the starter config puts this label on the PR
release-cli release --config ./release.config.json --dry-run   # preview
release-cli release --config ./release.config.json --no-dry-run # real release (asks for confirmation)
# ...review and merge the release PR, then:
release-cli publish --config ./release.config.json --no-dry-run # tag v1.3.0 + GitHub release
# finally, merge the production branch back into the base branch: the next release requires it
```

The merge back is needed when release PRs are merged with a merge commit (`productionMergeStyle: merge`) and whenever `changelog.file` is set. With `squash` and no `changelog.file` it is optional but still recommended: GitHub otherwise lists the commits of earlier releases again in every squash message.

`release.config.json` ships with `"dryRun": true`. A real release needs `"dryRun": false` in the config or `--no-dry-run` on the command line.

Pin the release to a commit (must be in the base branch history):

```bash
release-cli release --config ./release.config.json --commit abc123def456
```

Override config values:

```bash
release-cli release --config ./release.config.json \
  --base-branch dev --production-branch main --commit abc123def456
```

### Command reference

| Command | Purpose |
|---|---|
| `release-cli release --config <file>` | Run (or preview) a release |
| `release-cli publish --config <file>` | After the release PR is merged: tag its merge commit with the recorded version, push the tag, create a GitHub release |
| `release-cli init [-o file] [--force]` | Write a starter config; never overwrites without confirmation |
| `release-cli config --config <file>` | Validate and print the effective configuration |

`release` options: `--config <path>`, `--commit <hash>`, `--base-branch`, `--production-branch`, `--dry-run`, `--no-dry-run`, `--no-push` (implies `--no-pr`), `--no-pr`, `-y/--yes` (skip confirmation), `-C/--cwd <path>` (repository directory, default: current directory), `--notes-file <path>` (also write the full, untruncated notes as Markdown; parent directories are created; written in dry-run too), `--json`, `--verbose`, `--help`, `--version`. CLI flags override the config file.

**Configuration lookup:** without `--config`, `release`, `publish` and `config` use `release.config.json` at the root of the repository (`-C` or the current directory) and print which file they used. No other directory or file name is searched; outside a repository `--config` is required.

**`--json`** (`release`, `publish`): all human output goes to stderr and stdout gets exactly one JSON line. `release`: `{ ok, dryRun, branch, cutoff, head, commitCount, version, title, pushed, pullRequest, notesFile, warnings }` (`head` is the branch tip: the cutoff, or the `changelog.file` commit on top of it). `publish`: `{ ok, dryRun, version, tag, sha, pullRequestNumber, pullRequestUrl, releaseUrl, warnings }`. `version` is `{ previous, next, bump, tag }` in `release` and `{ previous, next }` in `publish`; versions have no tag prefix and `previous` is `null` for a first release (or when a dry-run of `publish` has not fetched the merge commit yet, which `warnings` says). `warnings` holds the plan's notes, such as a PR preflight that would fail in a real run. On failure, usage errors included: `{ ok: false, error, step, hint, partialState }`, with the usual exit code.

`publish` options: `--config <path>`, `--pr <number>` (default: the most recently merged `<branchPrefix>/*` PR into the production branch), `--dry-run`, `--no-dry-run`, `-y/--yes`, `-C/--cwd <path>`, `--json`, `--verbose`. Only pull requests from a `<branchPrefix>/*` branch in the same repository qualify (fork PRs are refused, since their author can edit the description after the merge); the plan shows the PR author. It reads the version from the hidden marker that `release` writes into the PR description, checks that the PR's merge commit is on the production branch, that the version is above the previous release in its history, that the commit is not already released under another version, and that the tag is not in use at another commit, then runs `git tag --annotate`, pushes only that tag (never forced), and runs `gh release create <tag> --verify-tag` with the PR description (minus the marker) as notes. It needs a Git committer identity for the annotated tag. If a later step fails, the error lists the tag left behind; run `publish` again to finish (a tag that already points at the merge commit is reused), or use the printed commands to delete it.

To release under a different version than the suggested one, edit the version in the marker line of the PR description before publishing; the visible `Version:` line follows it in the GitHub release. With `changelog.file`, also change the heading in that file on the release branch before merging. Anyone with write access to the repository can do that, and `publish` cannot tell who did, so check the version in the plan. In CI, put an approval on the job that runs `publish --yes` if that matters to you.

### In CI (GitHub Actions)

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0                          # full history: release and publish refuse shallow clones
    token: ${{ secrets.RELEASE_TOKEN }}     # used by git push
- run: npx @souravojha/git-release-cli release --no-dry-run --yes --json --notes-file "$RUNNER_TEMP/notes.md" > "$RUNNER_TEMP/release.json"
  env:
    GH_TOKEN: ${{ secrets.RELEASE_TOKEN }}  # used by gh
```

The default `GITHUB_TOKEN` works for both too, if the job has `contents: write` and `pull-requests: write` and the repository allows Actions to create pull requests; PRs it opens do not trigger other workflows.

Write output files outside the checkout (here `$RUNNER_TEMP`): an untracked file in the repository fails the clean-working-tree check.

Set `release.timezone` to `utc` so branch names do not depend on the runner's zone.

## External configuration

Keep every project's config in one place, outside the repositories:

```text
~/release-configs/
├── project-a.json
├── project-b.json
└── project-c.json
```

```bash
cd ~/code/project-a
release-cli release --config ~/release-configs/project-a.json
```

Relative `--config` paths resolve from the directory you invoke the command in (`~/` is expanded too).

## Configuration reference

Unknown properties are rejected, so typos fail loudly. Do not put credentials in this file.

```json
{
  "release": { "baseBranch": "dev", "productionBranch": "main", "branchPrefix": "release", "branchTimestampFormat": "YYYYMMDD-HHmmss", "productionMergeStyle": "merge", "timezone": "local", "tagPrefix": "v", "initialVersion": "0.1.0" },
  "pullRequest": { "title": "Release: {date}", "draft": false, "labels": ["release"], "reviewers": [], "assignees": [], "includeCommitAuthors": false },
  "git": { "remote": "origin", "fetchBeforeRelease": true, "requireCleanWorkingTree": true },
  "changelog": { "includeMerges": false, "links": true, "file": null, "exclude": [], "hiddenTypes": [], "headings": {}, "typeAliases": {} },
  "options": { "dryRun": true, "pushBranch": true, "createPullRequest": true }
}
```

| Property | Default | Notes |
|---|---|---|
| `release.baseBranch` | **required** | Development branch the release is cut from. Letters, digits, `. _ - /`. |
| `release.productionBranch` | **required** | PR target. Must differ from `baseBranch`. |
| `release.branchPrefix` | `release` | Release branch is `<prefix>/<timestamp>`. |
| `release.branchTimestampFormat` | `YYYYMMDD-HHmmss` | Tokens `YYYY MM DD HH mm ss` (in `release.timezone`); separators `- _ .`; must include `YYYY`, `MM`, `DD`. |
| `release.productionMergeStyle` | `merge` | `merge`: production must be an ancestor of the cutoff. `squash`: for repos whose release PRs are squash-merged into production (production is never an ancestor of base). Ancestry is replaced by a content check (abort if the release would revert a production-only change) and commits already listed in production squash-commit messages are left out of the notes. A commit counts as listed only if a production commit made at or after it names its subject, and each listed line covers one commit, so a later commit that reuses a released subject (e.g. `fix: typo`) still appears. One exception: without merging production back, a squash message also repeats older commits, so a commit that reuses a released subject and lands while the release PR is open can be taken for released. When commit times were rewritten after a release (base branch rebased, clock skew), a released commit can show up again in the notes. |
| `release.timezone` | `local` | `local` or `utc`. Time zone for the branch timestamp and the `{date}` title placeholder. Use `utc` when releases run from CI and laptops, so names do not depend on the machine's zone. |
| `release.tagPrefix` | `v` | Prefix of version tags (`v1.2.3`). May be empty. |
| `release.initialVersion` | `0.1.0` | Version suggested when production has no version tag yet. |
| `pullRequest.title` | `Release: {date}` | Placeholders `{date}` (e.g. `19 November 2026`), `{branch}`, `{commit}` (7-char cutoff), `{version}` (suggested tag, e.g. `v1.3.0`). Unknown placeholders are rejected. |
| `pullRequest.draft` | `false` | Create a draft PR. |
| `pullRequest.labels` | `[]` | Labels must already exist in the GitHub repo. |
| `pullRequest.reviewers` / `assignees` | `[]` | GitHub logins (or `org/team` for reviewers). |
| `pullRequest.includeCommitAuthors` | `false` | Append `— Author` to changelog entries. |
| `git.remote` | `origin` | Remote used for fetch, push, and as the source of truth for base/production. |
| `git.fetchBeforeRelease` | `true` | `git fetch <remote>` before a real run. |
| `git.requireCleanWorkingTree` | `true` | Fail on any uncommitted or untracked file. |
| `changelog.includeMerges` | `false` | Include merge commits in notes. |
| `changelog.links` | `true` | Link each short hash to its commit and `#123` references to the issue/PR, using the web URL derived from the configured remote URL (`git@host:owner/repo`, `ssh://`, `https://`; credentials and ports dropped). SSH host aliases (`git@github-work:o/r`) are looked up in your SSH configuration. Local-path remotes get no links. Link shapes (`/commit/`, `/issues/`) follow GitHub. |
| `changelog.file` | `null` | Path (relative to the repository root) of a changelog to update, e.g. `CHANGELOG.md`. The release branch then gets one extra commit, `chore(release): <tag>`, on top of the cutoff, adding a `## <tag> — YYYY-MM-DD` section with the notes (the file is created if missing). It is built with a temporary index, so your checkout is never touched. Needs a Git author/committer identity. The section goes above the older ones, below the title, any introduction and an `Unreleased` section. **After the release PR is merged, merge the production branch back into the base branch**, otherwise the next release fails the ancestry (or, in squash mode, the revert) check because that commit is missing from base. |
| `changelog.exclude` | `[]` | Regular expressions tested against each commit's first line; matching commits are dropped entirely (not counted, not in notes, no version bump). Case-sensitive, e.g. `["^chore\\(release\\)", "^Bump "]`. The plan notes how many were excluded. |
| `changelog.hiddenTypes` | `[]` | Commit types or section keys left out of the notes (e.g. `["chore", "ci"]`). They still count for the version bump. Breaking changes are never hidden. |
| `changelog.headings` | `{}` | Rename sections by key: `breaking feat fix perf refactor docs test build ci chore style revert other`, e.g. `{ "feat": "New Features" }`. |
| `changelog.typeAliases` | `{}` | Map extra commit types to a section key, e.g. `{ "feature": "feat", "deps": "chore" }`. A type mapped to `feat` also bumps the minor version. Cannot target `breaking`. |
| `options.dryRun` | `true` | Preview only. |
| `options.pushBranch` | `true` | Push the release branch. |
| `options.createPullRequest` | `true` | Open a PR; requires `pushBranch`. |

A JSON Schema for editors is in `schemas/release-config.schema.json`.

## Changelog categories

Release notes come from `git log <production>..<cutoff>` (not from GitHub PRs), so commits already in production are never listed. Sections appear in this order, empty ones omitted:

Breaking Changes · Features (`feat`) · Bug Fixes (`fix`) · Performance Improvements (`perf`) · Code Refactoring (`refactor`) · Documentation (`docs`) · Tests (`test`) · Build System (`build`) · CI/CD (`ci`) · Maintenance (`chore`) · Code Style (`style`) · Reverts (`revert`) · Other Changes

- `feat(auth): add SSO login` renders as `- **auth:** Add SSO login (abc1234)`.
- Breaking changes (`feat!:`, `fix(api)!:`, or a `BREAKING CHANGE:` footer) are listed only under **Breaking Changes**, with the footer text.
- Non-conventional and unknown-type commits go to **Other Changes**; nothing is dropped. Merge commits are skipped unless `changelog.includeMerges` is true.

## Versioning

Each release suggests the next version. The current version is the highest `<tagPrefix>X.Y.Z` tag reachable from the production branch; pre-release and other tags are ignored. Any breaking change bumps the major part, any `feat` (or type aliased to it) the minor part, anything else the patch part. With no tag yet, `release.initialVersion` is used and the plan notes it (tags that only the remote has are taken into account). A breaking change on `0.x` goes to `1.0.0`, as in semantic-release. The plan prints `Version: v1.2.3 -> v1.3.0 (minor)`, the title can use `{version}`, and the PR body starts with a hidden `<!-- release-cli:version=1.3.0 -->` line that `publish` reads. The visible `Version:` line in the PR body appears once production has a version tag (or when the title uses `{version}` or `changelog.file` is set), so projects without version tags see none.

Publish each release before cutting the next one: a merged but unpublished release has no tag, so the next suggestion does not count from it. The plan notes this once the project has a version tag, and also a suggested tag that already exists off production.

## Release workflow

1. Parse arguments, load and validate config (CLI overrides applied first).
2. Verify the Git repository and (optionally) a clean working tree.
3. Verify the remote, and `gh` installation/authentication/repository when a PR is requested. Check that `gh` and the remote mean the same repository, that every configured label exists and that every reviewer/assignee can be assigned in it.
4. Fetch the remote (real runs only).
5. Resolve `<remote>/<base>` and `<remote>/<production>`; confirm both exist on the remote and match local tracking refs.
6. Resolve the cutoff: `--commit` (validated hex, must exist) or the latest base commit. It is printed.
7. Validate ancestry (below), compute the range, generate notes and the branch name; check the branch is free locally and remotely.
8. Print the full plan. Stop here in dry-run.
9. Ask for confirmation (or `--yes`).
10. `git branch --no-track <branch> <cutoff>`, then `git push --no-follow-tags --set-upstream <remote> refs/heads/<branch>:refs/heads/<branch>` (only the branch, even with `push.followTags`), then `gh pr create`.
11. Print a summary and the PR URL.

With `changelog.file` set, step 10 first creates the `chore(release): <tag>` commit on top of the cutoff and points the branch at it instead of the cutoff.

The release branch is created **without switching** your current branch (`git branch`, not `git switch -c`), so your checkout and working tree are never disturbed. It points at exactly the cutoff commit (or, with `changelog.file`, at the changelog commit on top of it).

## Safety model

- **Dry-run** (default in starter config, and the schema default) never creates branches, pushes, creates PRs, fetches, or touches files. It reads local refs plus read-only `ls-remote` queries, and warns when remote-tracking refs may be stale.
- **Ancestry:** the production branch must be an ancestor of the cutoff (`git merge-base --is-ancestor`), otherwise the PR would drop production-only commits; the cutoff must also be in the base branch history. Violations abort before anything is created.
- **Shallow repositories:** if ancestry cannot be proven, the run fails (run `git fetch --unshallow`). Checks are never skipped.
- **Detached HEAD** is fine, since no branch switch happens; it is noted in the plan.
- **No overwrites:** an existing local or remote branch with the generated name aborts the run. Pushes never force.
- **Empty range:** previewable, but a real run refuses ("Nothing to release").
- **PR preflight:** labels, reviewers and assignees are checked with `gh` before anything is created, so a typo cannot fail `gh pr create` after the branch is pushed. Labels match case-insensitively; team reviewers (`org/team`) and handles such as `@copilot` are not verified and are noted, and so is anything the token cannot check; a reviewer who is the PR author (the `gh` user) is dropped with a note, since GitHub rejects that request. In dry-run a failing check becomes a note.
- **Pull requests:** an existing open PR for the same head/base (never one from a fork) is reported and reused (no duplicate). A merged PR for the head aborts; a closed one produces a warning and a new PR. PR bodies are passed through a private temp file that is always removed. Release notes longer than GitHub's PR body limit are cut at a line boundary (about 60,000 characters) with a footer saying how many lines were left out, and the plan notes it. PRs are never merged and branches never deleted.
- **Partial failures:** if the branch exists but a later step fails, the error names the failed step, lists what was left in place, and prints the exact commands to delete it (`git branch -D <branch>`, plus `git push <remote> --delete refs/heads/<branch>` when it was pushed). When a push fails, the remote is asked whether it has the branch or tag anyway; if `gh` fails after creating the PR, its URL is listed. Ctrl-C and `SIGTERM` stop the run and print the same report. Nothing is rolled back automatically.
- Processes are spawned with argument arrays (no shell), with timeouts; config never holds secrets.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Not a Git repository` | Run inside the repo or pass `-C <path>`. |
| `Branch "x" was not found on remote` | Check names; `git fetch <remote>`; verify `git.remote`. |
| `differs from the remote` | Local tracking ref is stale; enable `fetchBeforeRelease` or fetch manually. |
| `Production branch ... is not an ancestor` | Production has commits the cutoff lacks. Merge production into the base branch, or choose a later cutoff. |
| `shallow repository` | `git fetch --unshallow`. |
| `Working tree has uncommitted changes` | Commit or stash, or set `requireCleanWorkingTree` to `false`. |
| `already exists locally/on remote` | Branch names are per-second; retry, or change prefix/format. |
| `GitHub CLI is not authenticated` | `gh auth login`. |
| `gh ... could not resolve this repository` | Ensure the remote is on GitHub; with several remotes run `gh repo set-default`. |
| `Missing labels: ...` / `unknown users: ...` | Create the label (`gh label create <name>`) or fix `pullRequest.labels` / `reviewers` / `assignees`. Nothing was created. |
| `gh pr create` fails after push | The branch stays pushed (the error lists it). If the error also lists a PR, finish that one. Otherwise fix the cause, then create the PR manually or re-run (a new branch is cut). |
| `Remote "origin" is a/b, but gh uses c/d` | Usually a fork, or a mirror on another host: run `gh repo set-default`, or point `git.remote` at the other remote. |
| `is not above v…` / `already released as v…` | The version marker in the PR description was edited or is out of date. Correct it, then publish again. |
| `Confirmation required but no interactive terminal` | Pass `--yes`. |
| Config error exit code `2` | See the listed property paths. |

Use `--verbose` to log every Git and `gh` invocation.

## Development

```bash
git clone https://github.com/sourav-ojha/git-release-cli.git && cd git-release-cli
npm install
npm run lint
npm test                    # unit tests
npm run test:integration    # temp-repo integration tests (fake gh, no network)
npm pack --dry-run          # inspect published files
node src/cli.js --help      # run locally
npm link                    # expose `release-cli` globally from source
```

Regenerate the JSON schema after changing `src/config/schema.js`: `node scripts/generate-schema.js` (a test fails when it is stale).

### Publishing (manual)

```bash
npm test && npm run test:integration && npm run lint
npm version patch            # or minor / major; updates package.json and tags
npm pack --dry-run
npm publish --access public  # requires npm login and the @souravojha scope
```

## License

MIT
