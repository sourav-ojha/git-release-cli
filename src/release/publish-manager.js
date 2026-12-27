import { remoteBranchSha, resolveRefSha, trackingRef } from '../git/branches.js';
import { GitClient } from '../git/client.js';
import { isAncestor } from '../git/commits.js';
import { assertRemoteExists, fetchRemote, isShallowRepository, resolveRepositoryRoot } from '../git/repository.js';
import {
  assertValidTagName, createAnnotatedTag, localTagCommit, pushTag, remoteTagCommits,
} from '../git/tags.js';
import { GitHubClient } from '../github/client.js';
import { assertRemoteIsRepository } from '../github/preflight.js';
import { findMergedReleasePullRequest } from '../github/pull-request.js';
import { createGitHubRelease } from '../github/release.js';
import { ReleaseError, SafetyError, UserAbortError } from '../utils/errors.js';
import { interruptSignal } from '../utils/command-runner.js';
import { createNullLogger } from '../utils/logger.js';
import { describePush, pushAndRecord } from './push-outcome.js';
import { compareSemver, latestVersionTag, parseSemver, parseVersionMarker, releaseNotesFromBody } from './version.js';

/**
 * After the release PR is merged: tag its merge commit with the version recorded in the PR body,
 * push the tag and create a GitHub release with the PR's notes. Dry-run stops after the plan.
 *
 * Steps that an earlier, failed run already completed are skipped: a tag that points at the merge
 * commit is reused. The PR description can be edited after the merge, so the version is only
 * accepted when it is above the previous release and the commit has no other version tag.
 *
 * @param {object} p
 * @param {object} p.config   validated effective config
 * @param {string} p.cwd      directory inside the target repository
 * @param {number} [p.pr]     publish this PR instead of the latest merged release PR
 * @returns {Promise<{dryRun: boolean, version: {previous: string|null, next: string}, tag: string, sha: string, notes: string[], pullRequest: {number: number, url: string, author: string|null}, releaseUrl?: string}>}
 */
export async function runPublish({
  config, cwd, pr, logger = createNullLogger(), confirm, yes = false, runner, github,
}) {
  const dryRun = config.options.dryRun;
  const { remote } = config.git;
  const { productionBranch, branchPrefix, tagPrefix } = config.release;
  // tagged: the local tag exists; pushed: true, false, or null when unknown
  const state = { tagged: false, pushed: false, tag: null };
  let step = 'initialize';
  const at = (name) => {
    interruptSignal.throwIfAborted();
    step = name;
    logger.debug(`step: ${name}`);
  };

  try {
    at('verify repository');
    let git = new GitClient({ cwd, runner, logger });
    const repoRoot = await resolveRepositoryRoot(git);
    git = new GitClient({ cwd: repoRoot, runner, logger });
    await assertRemoteExists(git, remote);
    const notes = [];
    if (await isShallowRepository(git)) {
      const message = 'Repository is shallow, so earlier releases in its history cannot be checked.';
      if (!dryRun) throw new SafetyError(message, { hint: 'Run "git fetch --unshallow", or check out with full history in CI (fetch-depth: 0).' });
      notes.push(`${message} A real run refuses this.`);
    }

    at('verify GitHub CLI');
    const gh = github ?? new GitHubClient({ cwd: repoRoot, runner, logger });
    await gh.assertInstalled();
    await gh.assertAuthenticated();
    const repo = await gh.resolveRepository();
    await assertRemoteIsRepository(gh, git, { remote, repo });

    at('fetch remote');
    if (config.git.fetchBeforeRelease && !dryRun) {
      logger.step(`Fetching ${remote}…`);
      await fetchRemote(git, remote);
    } else if (config.git.fetchBeforeRelease) {
      notes.push(`Dry-run does not fetch; using existing ${remote}/* remote-tracking refs, which may be stale.`);
    }

    at('find release pull request');
    const pullRequest = await findMergedReleasePullRequest(gh, { repo, base: productionBranch, branchPrefix, number: pr });
    const version = parseVersionMarker(pullRequest.body);
    if (!version) {
      throw new SafetyError(`Pull request #${pullRequest.number} has no valid release-cli version marker in its description.`, {
        hint: 'Only pull requests opened by "release-cli release" can be published. The marker is a line such as <!-- release-cli:version=1.3.0 -->. Tag it manually, or pass --pr <number>.',
      });
    }
    const tag = `${tagPrefix}${version}`;
    state.tag = tag;
    await assertValidTagName(git, tag);

    at('verify merge commit');
    const sha = pullRequest.mergeCommit?.oid;
    if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) {
      throw new SafetyError(`Pull request #${pullRequest.number} has no merge commit.`);
    }
    const fetchHint = config.git.fetchBeforeRelease && !dryRun
      ? `Check that "${productionBranch}" on ${remote} contains the merge.`
      : `Run "git fetch ${remote}" (or enable git.fetchBeforeRelease) and retry.`;
    const prodRef = trackingRef(remote, productionBranch);
    const prodSha = await resolveRefSha(git, prodRef);
    if (!prodSha) {
      throw new SafetyError(`Branch "${productionBranch}" was not found on remote "${remote}".`, { hint: fetchHint });
    }
    const available = Boolean(await resolveRefSha(git, sha));
    // whether the checks against production's history can be made here
    const local = available && (await isAncestor(git, sha, prodRef));
    if (!local) {
      const mayBeStale = dryRun && (!available || (await remoteBranchSha(git, remote, productionBranch)) !== prodSha);
      if (!mayBeStale) {
        throw new SafetyError(available
          ? `Merge commit ${sha.slice(0, 12)} is not in the history of "${productionBranch}".`
          : `Merge commit ${sha.slice(0, 12)} of pull request #${pullRequest.number} is not available locally.`, { hint: fetchHint });
      }
      const fetchFirst = config.git.fetchBeforeRelease ? 'A real run fetches first, then' : `Run "git fetch ${remote}" first; a real run then`;
      notes.push(`Merge commit ${sha.slice(0, 12)} is not in the local copy of "${productionBranch}" yet. ${fetchFirst} checks that it is on "${productionBranch}" and that the version is above the previous one.`);
    }

    at('verify tag');
    const localCommit = await localTagCommit(git, tag);
    if (localCommit && localCommit !== sha) {
      throw new SafetyError(`Tag "${tag}" already exists locally at another commit (${localCommit.slice(0, 12)}). It will not be moved.`);
    }
    const remoteTags = await remoteTagCommits(git, remote, tagPrefix);
    const remoteCommit = remoteTags.get(tag);
    if (remoteCommit && remoteCommit !== sha) {
      throw new SafetyError(`Tag "${tag}" already exists on remote "${remote}" at another commit (${remoteCommit.slice(0, 12)}). It will not be moved.`);
    }
    const other = [...remoteTags].find(([name, commit]) => commit === sha && name !== tag && parseSemver(name.slice(tagPrefix.length)));
    if (other) {
      throw new SafetyError(`Pull request #${pullRequest.number} is already released as ${other[0]}, but its description now says ${tag}.`, {
        hint: 'Restore the version marker in the description. To release the same commit under a second version, tag it manually.',
      });
    }
    const previous = local ? await latestVersionTag(git, sha, tagPrefix, { remoteTags, ignore: tag }) : null;
    if (previous && compareSemver(parseSemver(version), parseSemver(previous.version)) <= 0) {
      throw new SafetyError(`${tag} is not above ${previous.tag}, the previous release in the history of this pull request.`, {
        hint: 'Correct the version marker in the pull request description, then publish again.',
      });
    }
    state.tagged = Boolean(localCommit);
    state.pushed = Boolean(remoteCommit);
    const resumed = state.tagged || state.pushed;
    if (resumed) {
      notes.push(`Tag ${tag} already points at the merge commit${state.pushed ? ` on ${remote}` : ' locally'}; continuing from there.`);
      const existing = await gh.releaseUrl(repo, tag);
      if (existing) throw new SafetyError(`${tag} is already published: ${existing}`);
    }

    at('display plan');
    const versions = { previous: previous?.version ?? null, next: version };
    logger.plain(formatPublishPlan({ dryRun, repo, pullRequest, tag, sha, remote, notes, previousTag: previous?.tag ?? (local ? '(none)' : '(unknown until fetched)'), state }));
    const summary = {
      version: versions, tag, sha, notes, pullRequest: { number: pullRequest.number, url: pullRequest.url, author: pullRequest.author?.login ?? null },
    };
    if (dryRun) {
      logger.plain('');
      logger.success('Dry run complete. No tag or release was created.');
      return { dryRun: true, ...summary };
    }

    at('confirm');
    if (!yes) {
      const actions = [
        ...(resumed ? [] : [`Create tag ${tag} at ${sha.slice(0, 12)}`]),
        ...(state.pushed ? [] : [`push ${tag} to ${remote}`]),
        `create GitHub release ${tag}`,
      ].join(', ');
      if (!(await confirm?.(`${actions[0].toUpperCase()}${actions.slice(1)}?`))) throw new UserAbortError();
    }

    if (!resumed) {
      at('create tag');
      await createAnnotatedTag(git, tag, sha, `Release ${tag}`);
      state.tagged = true;
      logger.success(`Created tag ${tag} at ${sha.slice(0, 12)}`);
    }

    if (!state.pushed) {
      at('push tag');
      await pushAndRecord({
        push: () => pushTag(git, remote, tag),
        remoteHasIt: async () => (await remoteTagCommits(git, remote, tag)).get(tag) === sha,
        record: (pushed) => { state.pushed = pushed; },
      });
      logger.success(`Pushed ${tag} to ${remote}`);
    }

    at('create GitHub release');
    const releaseUrl = await createGitHubRelease(gh, { repo, tag, title: tag, notes: releaseNotesFromBody(pullRequest.body, tag) });
    logger.success(`Created GitHub release ${releaseUrl}`);
    return { dryRun: false, ...summary, releaseUrl };
  } catch (error) {
    throw annotate(error, step, state, config);
  }
}

function formatPublishPlan({ dryRun, repo, pullRequest, tag, sha, remote, notes, previousTag, state }) {
  const operations = [
    ...(state.tagged || state.pushed ? [] : [`git tag --annotate --message "Release ${tag}" ${tag} ${sha}`]),
    ...(state.pushed ? [] : [`git push --no-follow-tags ${remote} refs/tags/${tag}:refs/tags/${tag}`]),
    `gh release create ${tag} --verify-tag --title ${tag} --notes-file <pull request description>`,
  ];
  const lines = [
    dryRun ? 'PUBLISH PLAN — DRY RUN (no changes will be made)' : 'PUBLISH PLAN',
    '',
    `  Repository:    ${repo}`,
    `  Pull request:  #${pullRequest.number} ${pullRequest.url} (${pullRequest.headRefName}, by ${pullRequest.author?.login ?? 'unknown'})`,
    `  Version:       ${previousTag} -> ${tag}`,
    `  Tag:           ${tag} at ${sha}`,
    '',
    dryRun ? 'Operations that would run:' : 'Operations:',
    ...operations.map((op, i) => `  ${i + 1}. ${op}`),
  ];
  if (notes.length) lines.push('', ...notes.map((n) => `Note: ${n}`));
  return lines.join('\n');
}

/** Steps after which something may exist that the user has to know about. */
const MUTATING_STEPS = ['create tag', 'push tag', 'create GitHub release'];

function annotate(error, step, state, config) {
  const err = error instanceof ReleaseError ? error : new ReleaseError(error.message ?? String(error), { cause: error });
  err.step ??= step;
  if (!MUTATING_STEPS.includes(step) || (!state.tagged && state.pushed === false)) return err;
  const { remote } = config.git;
  if (state.tagged) err.partialState.push(`Tag "${state.tag}" exists locally and was left in place.`);
  err.partialState.push(describePush(`Tag "${state.tag}"`, remote, state.pushed));
  if (step === 'create GitHub release') {
    err.partialState.push(`The GitHub release may exist if gh timed out; check with: gh release view ${state.tag}`);
  }
  err.partialState.push('Nothing was rolled back. Run publish again to finish: it continues from the existing tag. Or undo it:');
  if (state.tagged) err.partialState.push(`Delete the local tag: git tag -d ${state.tag}`);
  if (state.pushed !== false) err.partialState.push(`Delete the remote tag: git push ${remote} --delete refs/tags/${state.tag}`);
  return err;
}
