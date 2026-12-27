import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateChangelog } from '../changelog/generator.js';
import {
  assertValidBranchName, createBranchAt, pushBranch, remoteBranchSha, resolveRefSha, trackingRef,
} from '../git/branches.js';
import { listCommitMessagesSince, listCommitsInRange, resolveCommitHash } from '../git/commits.js';
import { GitClient } from '../git/client.js';
import { repoWebUrl } from '../git/remote-url.js';
import {
  assertRemoteExists, currentBranch, fetchRemote, isShallowRepository, isWorkingTreeClean, resolveRepositoryRoot,
} from '../git/repository.js';
import { localTagCommit, remoteTagCommits } from '../git/tags.js';
import { assertCutoffInBase, assertNoProductionRegression, assertProductionIsAncestor } from '../git/validation.js';
import { GitHubClient } from '../github/client.js';
import { assertPullRequestTargets, assertRemoteIsRepository } from '../github/preflight.js';
import { ensurePullRequest, listMergedReleasePullRequests, renderTitle } from '../github/pull-request.js';
import { interruptSignal } from '../utils/command-runner.js';
import { createNullLogger } from '../utils/logger.js';
import { ReleaseError, SafetyError, UserAbortError } from '../utils/errors.js';
import { assertBranchAvailable, generateBranchName } from './release-branch.js';
import { createFileCommit, formatSection, insertSection, readFileAt } from './changelog-file.js';
import { filterReleasedCommits } from './released-commits.js';
import { describePush, pushAndRecord } from './push-outcome.js';
import { bumpFor, latestVersionTag, nextVersion, parseVersionMarker } from './version.js';
import { buildPullRequestBody, formatFinalSummary, formatPlan } from './release-summary.js';

/**
 * Orchestrates a release. Order mirrors the documented workflow; any failure is tagged with
 * the failing step and, if mutations already happened, with the partial state.
 *
 * @param {object} p
 * @param {object} p.config      validated effective config
 * @param {string} p.cwd         directory inside the target repository
 * @param {string} [p.commit]    optional cutoff hash
 * @param {Function} [p.confirm] async (question) => boolean; required for real runs unless `yes`
 * @param {boolean} [p.yes]      skip the confirmation prompt
 * @param {Date} [p.now]
 */
export async function runRelease({
  config, cwd, commit, logger = createNullLogger(), confirm, yes = false, now = new Date(), runner, github, notesFile,
}) {
  const dryRun = config.options.dryRun;
  const { remote } = config.git;
  const { baseBranch, productionBranch } = config.release;
  const state = { branchCreated: false, pushed: false, branch: null };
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
    const shallow = await isShallowRepository(git);
    const branchNow = await currentBranch(git);
    const notes = [];
    if (!branchNow) notes.push('HEAD is detached. This is fine: the release branch is created without switching branches.');
    if (shallow) notes.push('Repository is shallow; ancestry checks fail closed if they cannot be verified.');

    at('verify working tree');
    if (config.git.requireCleanWorkingTree) {
      const { clean, details } = await isWorkingTreeClean(git);
      if (!clean) {
        throw new SafetyError('Working tree has uncommitted changes.', {
          hint: `Commit or stash them (nothing is discarded), or set git.requireCleanWorkingTree to false.\n${details.split('\n').slice(0, 10).join('\n')}`,
        });
      }
    }

    at('verify binaries and remote');
    await assertRemoteExists(git, remote);
    let gh = github;
    let ghRepo;
    let reviewers = config.pullRequest.reviewers;
    if (config.options.createPullRequest) {
      gh ??= new GitHubClient({ cwd: repoRoot, runner, logger });
      try {
        await gh.assertInstalled();
        await gh.assertAuthenticated();
        ghRepo = await gh.resolveRepository();
        await assertRemoteIsRepository(gh, git, { remote, repo: ghRepo });
        const pr = config.pullRequest;
        const preflight = await assertPullRequestTargets(gh, {
          repo: ghRepo, labels: pr.labels, reviewers: pr.reviewers, assignees: pr.assignees,
        });
        notes.push(...preflight.warnings);
        reviewers = preflight.reviewers;
      } catch (e) {
        if (!dryRun) throw e;
        notes.push(`PR preflight would fail in a real run: ${e.message}`);
      }
    }

    at('fetch remote');
    if (config.git.fetchBeforeRelease && !dryRun) {
      logger.step(`Fetching ${remote}…`);
      await fetchRemote(git, remote);
    } else if (config.git.fetchBeforeRelease) {
      notes.push(`Dry-run does not fetch; using existing ${remote}/* remote-tracking refs, which may be stale.`);
    }

    at('resolve branches');
    await assertValidBranchName(git, baseBranch, 'base branch');
    await assertValidBranchName(git, productionBranch, 'production branch');
    const baseRef = trackingRef(remote, baseBranch);
    const prodRef = trackingRef(remote, productionBranch);
    const baseSha = await resolveRefSha(git, baseRef);
    const productionSha = await resolveRefSha(git, prodRef);
    for (const [name, sha] of [[baseBranch, baseSha], [productionBranch, productionSha]]) {
      if (!sha) {
        throw new SafetyError(`Branch "${name}" was not found on remote "${remote}".`, {
          hint: config.git.fetchBeforeRelease && !dryRun
            ? 'Check the branch name and remote.'
            : `Run "git fetch ${remote}" (or enable git.fetchBeforeRelease) and check the branch name.`,
        });
      }
    }
    for (const [name, sha] of [[baseBranch, baseSha], [productionBranch, productionSha]]) {
      let remoteSha;
      try {
        remoteSha = await remoteBranchSha(git, remote, name);
      } catch (e) {
        if (!dryRun) throw e;
        notes.push(`Could not contact ${remote} to verify "${name}": ${e.message}`);
        continue;
      }
      if (!remoteSha) {
        if (!dryRun) throw new SafetyError(`Branch "${name}" no longer exists on remote "${remote}".`);
        notes.push(`Branch "${name}" is missing on ${remote} (stale tracking ref).`);
      } else if (remoteSha !== sha) {
        const msg = `Local ${remote}/${name} (${sha.slice(0, 12)}) differs from the remote (${remoteSha.slice(0, 12)}).`;
        if (!dryRun) {
          throw new SafetyError(msg, { hint: `Run "git fetch ${remote}" or enable git.fetchBeforeRelease.` });
        }
        notes.push(`${msg} Fetch before a real run.`);
      }
    }

    at('resolve cutoff commit');
    let cutoff;
    let cutoffSource;
    if (commit) {
      cutoff = await resolveCommitHash(git, commit);
      cutoffSource = `explicit --commit ${commit}`;
    } else {
      cutoff = baseSha;
      cutoffSource = `latest of ${remote}/${baseBranch}`;
    }
    logger.step(`Release cutoff: ${cutoff} (${cutoffSource})`);

    at('validate ancestry');
    await assertCutoffInBase(git, { cutoff, baseRef, baseName: baseBranch, shallow });
    const squash = config.release.productionMergeStyle === 'squash';
    if (squash) {
      const check = await assertNoProductionRegression(git, { productionSha, cutoff, productionName: productionBranch, shallow });
      notes.push(...check.warnings);
    } else {
      await assertProductionIsAncestor(git, { productionSha, cutoff, productionName: productionBranch, shallow });
    }

    at('generate release notes');
    let rawCommits = await listCommitsInRange(git, prodRef, cutoff, { includeMerges: config.changelog.includeMerges });
    if (squash && rawCommits.length) {
      // Read all of production, not just what follows the merge-base: once production is merged
      // back into the base branch the merge-base is the production tip, yet the released base
      // commits are still outside production's history. Only squashes made at or after a commit
      // can list it.
      const since = rawCommits.reduce((min, c) => Math.min(min, c.committedAt), Infinity);
      const productionCommits = await listCommitMessagesSince(git, productionSha, since);
      const { kept, omitted } = filterReleasedCommits(rawCommits, productionCommits);
      rawCommits = kept;
      if (omitted.length) {
        notes.push(`${omitted.length} commit(s) already listed in ${productionBranch} squash commits were left out of the notes.`);
      }
    }
    const { exclude, hiddenTypes, headings, typeAliases, links } = config.changelog;
    const repoUrl = links ? await repoWebUrl(git, remote) : null;
    const { markdown, commits: parsedCommits, excluded } = generateChangelog(rawCommits, {
      includeAuthors: config.pullRequest.includeCommitAuthors, exclude, hiddenTypes, headings, typeAliases, repoUrl,
    });
    if (excluded) notes.push(`${excluded} commit(s) excluded by changelog.exclude.`);
    const commitCount = parsedCommits.length;

    at('suggest version');
    const { tagPrefix, initialVersion } = config.release;
    let remoteTags = new Map();
    try {
      remoteTags = await remoteTagCommits(git, remote, tagPrefix);
    } catch (e) {
      notes.push(`Could not check which version tags ${remote} has: ${e.message}`);
    }
    const latest = await latestVersionTag(git, prodRef, tagPrefix, { remoteTags });
    const bump = bumpFor(parsedCommits, typeAliases);
    const next = nextVersion(latest?.version ?? null, bump, initialVersion);
    const version = { previous: latest?.version ?? null, next, bump, tag: `${tagPrefix}${next}` };
    if (!latest) {
      notes.push(`No ${tagPrefix}X.Y.Z tag is reachable from ${remote}/${productionBranch}, so ${version.tag} is suggested.`);
    }
    if (commitCount > 0) {
      notes.push(...(await versionConflictNotes({
        // without any version tag the project may not use "publish" at all
        git, gh: ghRepo && latest ? gh : null, repo: ghRepo, remoteTags, productionBranch,
        branchPrefix: config.release.branchPrefix, tagPrefix, tag: version.tag,
      })));
    }
    const allExcluded = commitCount === 0 && excluded > 0;
    if (allExcluded) notes.push(`All ${excluded} commit(s) after ${productionBranch} were excluded by changelog.exclude; there is nothing to release.`);
    else if (commitCount === 0) notes.push(`No commits between ${productionBranch} and the cutoff; there is nothing to release.`);

    at('generate release branch name');
    const branch = generateBranchName(config.release, now);
    state.branch = branch;
    const availability = await assertBranchAvailable(git, remote, branch, { tolerateRemoteFailure: dryRun });
    if (availability.warning) notes.push(availability.warning);

    const title = renderTitle(config.pullRequest.title, {
      date: now, branch, commit: cutoff.slice(0, 7), version: version.tag, utc: config.release.timezone === 'utc',
    });
    const changelogFile = config.changelog.file;
    const changelogCommitMessage = `chore(release): ${version.tag}`;
    if (changelogFile) {
      at('verify changelog file');
      await readFileAt(git, cutoff, changelogFile); // fails now, not after the confirmation
      notes.push(`After merging, merge ${productionBranch} back into ${baseBranch}: the ${changelogFile} commit exists only on the release branch, and the next release requires it in ${baseBranch}.`);
    } else if (!squash) {
      notes.push(`After merging, merge ${productionBranch} back into ${baseBranch}: the next release requires the merge commit in ${baseBranch}.`);
    }
    const { body, truncated } = buildPullRequestBody({
      branch, base: baseBranch, production: productionBranch, cutoff, commitCount, markdown, version,
      // Projects that do not use version tags should not see a made-up version in their PRs.
      showVersion: Boolean(latest || changelogFile || config.pullRequest.title.includes('{version}')),
    });
    if (truncated) notes.push("PR description truncated to fit GitHub's limit; use --notes-file for the full notes.");
    const plan = {
      config, repoRoot, baseSha, productionSha, cutoff, cutoffSource, commitCount,
      branch, title, body, dryRun, notes, reviewers, version, changelogFile, changelogCommitMessage,
    };

    at('display plan');
    logger.plain(formatPlan(plan));
    if (notesFile) {
      at('write notes file');
      await mkdir(path.dirname(notesFile), { recursive: true });
      await writeFile(notesFile, `${markdown}\n`);
      logger.success(`Wrote release notes to ${notesFile}`);
    }
    if (dryRun) {
      logger.plain('');
      logger.success(`Dry run complete. Nothing was created, switched, pushed or modified${notesFile ? ' (apart from the notes file)' : ''}.`);
      return { dryRun: true, plan, branch, cutoff, version, notes: markdown, notesFile };
    }

    if (allExcluded) {
      throw new SafetyError(`Nothing to release: all ${excluded} commit(s) after ${productionBranch} were excluded by changelog.exclude.`, {
        hint: 'Check the changelog.exclude patterns, or wait for commits that should be released.',
      });
    }
    if (commitCount === 0) {
      throw new SafetyError(`Nothing to release: ${productionBranch} already contains the cutoff commit.`, {
        hint: 'Pick a later --commit or wait for new commits on the base branch.',
      });
    }

    at('confirm');
    if (!yes) {
      const ok = await confirm?.(`Create ${branch}${config.options.pushBranch ? ', push it' : ''}${config.options.createPullRequest ? ' and open a pull request' : ''}?`);
      if (!ok) throw new UserAbortError(notesFile ? 'Aborted by user. Nothing was changed apart from the notes file.' : undefined);
    }

    let head = cutoff;
    if (changelogFile) {
      at('create changelog commit');
      const current = await readFileAt(git, cutoff, changelogFile);
      const section = formatSection({ tag: version.tag, date: now, utc: config.release.timezone === 'utc', markdown });
      head = await createFileCommit(git, {
        parent: cutoff,
        file: changelogFile,
        content: insertSection(current?.content ?? null, section),
        mode: current?.mode,
        message: changelogCommitMessage,
      });
      logger.success(`Created ${changelogCommitMessage} (${head.slice(0, 12)}) on top of the cutoff`);
    }

    at('create release branch');
    await createBranchAt(git, branch, head);
    state.branchCreated = true;
    if ((await resolveRefSha(git, `refs/heads/${branch}`)) !== head) {
      throw new ReleaseError(`Branch ${branch} was created but does not point at ${head}.`);
    }
    logger.success(`Created local branch ${branch} at ${head.slice(0, 12)}`);

    let pullRequest = null;
    if (config.options.pushBranch) {
      at('push release branch');
      await pushAndRecord({
        push: () => pushBranch(git, remote, branch),
        remoteHasIt: async () => (await remoteBranchSha(git, remote, branch)) === head,
        record: (pushed) => { state.pushed = pushed; },
      });
      logger.success(`Pushed ${branch} to ${remote}`);
    }

    if (config.options.createPullRequest) {
      at('create pull request');
      const pushedSha = await remoteBranchSha(git, remote, branch);
      if (pushedSha !== head) {
        throw new ReleaseError(`Remote branch ${remote}/${branch} is not at the release head after push.`);
      }
      pullRequest = await ensurePullRequest(
        gh,
        {
          repo: ghRepo, base: productionBranch, head: branch, title, body,
          draft: config.pullRequest.draft, labels: config.pullRequest.labels,
          reviewers, assignees: config.pullRequest.assignees,
        },
        { logger },
      );
      if (pullRequest.created) logger.success(`Created pull request ${pullRequest.url}`);
      else logger.warn(`An open pull request already exists, none created: ${pullRequest.url}`);
    }

    step = 'summary'; // not at(): everything is done, so an interrupt no longer matters
    logger.plain('');
    logger.plain(formatFinalSummary({ branch, cutoff: head, commitCount, pushed: state.pushed, pullRequest, config }));
    return { dryRun: false, plan, branch, cutoff, head, version, pullRequest, pushed: state.pushed, notesFile };
  } catch (error) {
    throw annotate(error, step, state, config);
  }
}

function annotate(error, step, state, config) {
  const err = error instanceof ReleaseError ? error : new ReleaseError(error.message ?? String(error), { cause: error });
  err.step ??= step;
  if (state.branchCreated) {
    err.partialState.push(`Local branch "${state.branch}" was created and left in place.`);
    if (config.options.pushBranch) err.partialState.push(describePush(`Branch "${state.branch}"`, config.git.remote, state.pushed));
    err.partialState.push(`Delete the local branch: git branch -D ${state.branch}`);
    if (state.pushed !== false) err.partialState.push(`Delete the remote branch: git push ${config.git.remote} --delete refs/heads/${state.branch}`);
    err.partialState.push('Nothing was rolled back or deleted. Inspect it, then resume manually or delete the branch yourself.');
  }
  return err;
}

/**
 * Notes about versions that would make `publish` refuse this release later: the suggested tag is
 * taken, or an earlier release was merged but never tagged. Only notes, because a project may not
 * use version tags at all.
 */
async function versionConflictNotes({ git, gh, repo, remoteTags, productionBranch, branchPrefix, tagPrefix, tag }) {
  const notes = [];
  const exists = async (name) => remoteTags.has(name) || (await localTagCommit(git, name)) !== null;
  if (await exists(tag)) {
    notes.push(`Tag ${tag} already exists, but not in the known history of ${productionBranch}. If ${productionBranch} is up to date here, "publish" will refuse this version: edit the version in the first line of the PR description to use another one.`);
  }
  if (!gh) return notes;
  try {
    const [merged] = await listMergedReleasePullRequests(gh, { repo, base: productionBranch, branchPrefix });
    const version = parseVersionMarker(merged?.body);
    if (version && !(await exists(`${tagPrefix}${version}`))) {
      notes.push(`Release ${merged.url} (${tagPrefix}${version}) is merged but not published. Run "release-cli publish" for it first, otherwise this release does not count from ${tagPrefix}${version}.`);
    }
  } catch (e) {
    notes.push(`Could not check for unpublished releases: ${e.message}`);
  }
  return notes;
}
