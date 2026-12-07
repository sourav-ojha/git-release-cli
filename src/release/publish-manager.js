import { resolveRefSha, trackingRef } from '../git/branches.js';
import { GitClient } from '../git/client.js';
import { isAncestor } from '../git/commits.js';
import { assertRemoteExists, fetchRemote, resolveRepositoryRoot } from '../git/repository.js';
import {
  assertValidTagName, createAnnotatedTag, localTagExists, pushTag, remoteTagExists,
} from '../git/tags.js';
import { GitHubClient } from '../github/client.js';
import { findMergedReleasePullRequest } from '../github/pull-request.js';
import { createGitHubRelease } from '../github/release.js';
import { ReleaseError, SafetyError, UserAbortError } from '../utils/errors.js';
import { createNullLogger } from '../utils/logger.js';
import { parseVersionMarker, VERSION_MARKER } from './version.js';

/**
 * After the release PR is merged: tag its merge commit with the version recorded in the PR body,
 * push the tag and create a GitHub release with the PR's notes. Dry-run stops after the plan.
 *
 * @param {object} p
 * @param {object} p.config   validated effective config
 * @param {string} p.cwd      directory inside the target repository
 * @param {number} [p.pr]     publish this PR instead of the latest merged release PR
 * @returns {Promise<{dryRun: boolean, version: string, tag: string, sha: string, notes: string[], pullRequest: {number: number, url: string, author: string|null}, releaseUrl?: string}>}
 */
export async function runPublish({
  config, cwd, pr, logger = createNullLogger(), confirm, yes = false, runner, github,
}) {
  const dryRun = config.options.dryRun;
  const { remote } = config.git;
  const { productionBranch, branchPrefix, tagPrefix } = config.release;
  const state = { tagCreated: false, pushed: false, tag: null };
  let step = 'initialize';
  const at = (name) => {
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

    at('verify GitHub CLI');
    const gh = github ?? new GitHubClient({ cwd: repoRoot, runner, logger });
    await gh.assertInstalled();
    await gh.assertAuthenticated();
    const repo = await gh.resolveRepository();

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
      throw new SafetyError(`Pull request #${pullRequest.number} has no release-cli version marker in its description.`, {
        hint: 'Only pull requests opened by "release-cli release" can be published. Tag it manually, or pass --pr <number>.',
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
    if (!(await resolveRefSha(git, prodRef))) {
      throw new SafetyError(`Branch "${productionBranch}" was not found on remote "${remote}".`, { hint: fetchHint });
    }
    if (!(await resolveRefSha(git, sha))) {
      if (!dryRun) {
        throw new SafetyError(`Merge commit ${sha.slice(0, 12)} of pull request #${pullRequest.number} is not available locally.`, { hint: fetchHint });
      }
      notes.push(`Merge commit ${sha.slice(0, 12)} is not available locally yet (dry-run does not fetch); a real run fetches it and checks it is on "${productionBranch}".`);
    } else if (!(await isAncestor(git, sha, prodRef))) {
      throw new SafetyError(`Merge commit ${sha.slice(0, 12)} is not in the history of "${productionBranch}".`);
    }

    at('verify tag is free');
    if (await localTagExists(git, tag)) {
      throw new SafetyError(`Tag "${tag}" already exists locally. It will not be moved.`);
    }
    if (await remoteTagExists(git, remote, tag)) {
      throw new SafetyError(`Tag "${tag}" already exists on remote "${remote}". It will not be moved.`);
    }

    const releaseNotes = pullRequest.body.replace(new RegExp(`${VERSION_MARKER.source}\\r?\\n?`), '').trim();
    at('display plan');
    logger.plain(formatPublishPlan({ dryRun, repo, pullRequest, tag, sha, remote, notes }));
    const summary = { version, tag, sha, notes, pullRequest: { number: pullRequest.number, url: pullRequest.url, author: pullRequest.author?.login ?? null } };
    if (dryRun) {
      logger.plain('');
      logger.success('Dry run complete. No tag or release was created.');
      return { dryRun: true, ...summary };
    }

    at('confirm');
    if (!yes) {
      const ok = await confirm?.(`Create tag ${tag} at ${sha.slice(0, 12)}, push it to ${remote} and create a GitHub release?`);
      if (!ok) throw new UserAbortError();
    }

    at('create tag');
    await createAnnotatedTag(git, tag, sha, `Release ${tag}`);
    state.tagCreated = true;
    logger.success(`Created tag ${tag} at ${sha.slice(0, 12)}`);

    at('push tag');
    await pushTag(git, remote, tag);
    state.pushed = true;
    logger.success(`Pushed ${tag} to ${remote}`);

    at('create GitHub release');
    const releaseUrl = await createGitHubRelease(gh, { repo, tag, title: tag, notes: releaseNotes });
    logger.success(`Created GitHub release ${releaseUrl}`);
    return { dryRun: false, ...summary, releaseUrl };
  } catch (error) {
    throw annotate(error, step, state, config);
  }
}

function formatPublishPlan({ dryRun, repo, pullRequest, tag, sha, remote, notes }) {
  const lines = [
    dryRun ? 'PUBLISH PLAN — DRY RUN (no changes will be made)' : 'PUBLISH PLAN',
    '',
    `  Repository:    ${repo}`,
    `  Pull request:  #${pullRequest.number} ${pullRequest.url} (${pullRequest.headRefName}, by ${pullRequest.author?.login ?? 'unknown'})`,
    `  Tag:           ${tag} at ${sha}`,
    '',
    dryRun ? 'Operations that would run:' : 'Operations:',
    `  1. git tag --annotate --message "Release ${tag}" ${tag} ${sha}`,
    `  2. git push --no-follow-tags ${remote} refs/tags/${tag}:refs/tags/${tag}`,
    `  3. gh release create ${tag} --verify-tag --title ${tag} --notes-file <pull request description>`,
  ];
  if (notes.length) lines.push('', ...notes.map((n) => `Note: ${n}`));
  return lines.join('\n');
}

function annotate(error, step, state, config) {
  const err = error instanceof ReleaseError ? error : new ReleaseError(error.message ?? String(error), { cause: error });
  err.step ??= step;
  if (state.tagCreated) {
    err.partialState.push(`Tag "${state.tag}" was created locally and left in place.`);
    if (state.pushed) err.partialState.push(`Tag "${state.tag}" was pushed to "${config.git.remote}" and left in place.`);
    err.partialState.push(`Delete the local tag: git tag -d ${state.tag}`);
    if (state.pushed) err.partialState.push(`Delete the remote tag: git push ${config.git.remote} --delete refs/tags/${state.tag}`);
    err.partialState.push('Nothing was rolled back or deleted.');
  }
  return err;
}
