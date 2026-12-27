# Changelog

## 0.2.0 — 2026-12-27

- PR preflight: labels, reviewers and assignees are verified before the release branch is created or pushed.
- PR descriptions are truncated at a line boundary to stay under GitHub's 65,536-character body limit.
- After a partial failure, the error prints the exact commands to delete the local and (if pushed) remote release branch.
- An open pull request from a fork is no longer mistaken for the release PR when it uses the same branch name.
- A push whose reply is lost is reported by what the remote has, and a PR that `gh` created before failing is listed. Ctrl-C and `SIGTERM` print the same report.
- Release and publish refuse to run when `gh` works on another repository (or host) than the configured remote. SSH host aliases are followed, and extra push URLs for mirrors are fine.
- All `gh` calls go to the host of the resolved repository, so GitHub Enterprise works without `GH_HOST`.
- A timeout or interrupt no longer waits for helper processes that `git` or a hook leaves behind, and credentials in remote URLs are redacted from `git` and `gh` error output.
- Control characters in commit messages no longer reach the terminal or the notes.
- Squash mode no longer hides a new commit whose subject repeats one from an earlier release; matching now considers commit times and counts each listed line once. Released commits also stay out of the notes after production is merged back into the base branch.
- New `release.timezone` (`local` | `utc`, default `local`) for the branch timestamp and `{date}` in the PR title.
- Version suggestion from Conventional Commits and the latest production tag (`release.tagPrefix`, `release.initialVersion`), shown in the plan, available as `{version}` in the PR title, and recorded in the PR body.
- New `publish` command: after the release PR is merged, tag its merge commit with the recorded version, push the tag and create a GitHub release.
- Configurable release notes: `changelog.exclude`, `hiddenTypes`, `headings` and `typeAliases`.
- Release notes link commit hashes and `#123` references to the hosted repository (`changelog.links`, default on).
- `--json` output (including plan warnings) for `release` and `publish`, `--notes-file` for `release`, and automatic use of `release.config.json` at the repository root when `--config` is omitted.
- Optional `changelog.file`: the release branch gets a `chore(release): <tag>` commit that adds the notes to a CHANGELOG file (merge production back into base after releasing).
- Pushes use `--no-follow-tags`, so `push.followTags` can no longer push unrelated local tags along with the release branch.

## 0.1.0 — 2026-11-19

- Initial release: `release`, `init` and `config` commands.
- Release branch creation from an exact cutoff commit, with production-ancestry validation.
- Categorized Conventional Commits changelog with breaking-change section.
- `release.productionMergeStyle: squash` for squash-merged production branches.
- GitHub PR creation via `gh`, duplicate PR detection, dry-run mode.
