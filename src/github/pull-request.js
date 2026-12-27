import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitHubError, ReleaseError } from '../utils/errors.js';
import { formatLongDate } from '../utils/date.js';

/** Replace {date}, {branch}, {commit}, {version}. Unknown placeholders are rejected by the config schema. */
export function renderTitle(template, { date, branch, commit, version = '', utc = false }) {
  const values = { date: formatLongDate(date, { utc }), branch, commit, version };
  return template.replace(/\{(date|branch|commit|version)\}/g, (_m, key) => values[key]);
}

/** gh reads --label values as CSV, so a comma or quote in a label name must be quoted. */
const csvField = (text) => (/[",]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);

/** Build `gh pr create` arguments (pure; no shell strings). */
export function buildCreateArgs({ repo, base, head, title, bodyFile, draft, labels = [], reviewers = [], assignees = [] }) {
  const args = ['pr', 'create'];
  if (repo) args.push('--repo', repo);
  args.push('--base', base, '--head', head, '--title', title, '--body-file', bodyFile);
  if (draft) args.push('--draft');
  for (const l of labels) args.push('--label', csvField(l));
  for (const r of reviewers) args.push('--reviewer', r);
  for (const a of assignees) args.push('--assignee', a);
  return args;
}

/**
 * Find PRs with this head/base in any state. Fork PRs are left out: anyone can open one from a
 * branch of the same name.
 * @returns {Promise<{number:number,url:string,state:string}[]>}
 */
export async function findPullRequests(gh, { repo, base, head }) {
  const args = ['pr', 'list'];
  if (repo) args.push('--repo', repo);
  args.push('--head', head, '--base', base, '--state', 'all', '--json', 'number,url,state,headRefName,baseRefName,isCrossRepository', '--limit', '20');
  const out = await gh.exec(args);
  let list;
  try {
    list = JSON.parse(out || '[]');
  } catch (cause) {
    throw new GitHubError('Could not parse "gh pr list" output.', { cause });
  }
  return list.filter((pr) => pr.headRefName === head && pr.baseRefName === base && pr.isCrossRepository === false);
}

/**
 * Create a PR unless an open one exists.
 * - open PR: reused, nothing created
 * - merged PR for this head: refuse
 * - closed PR: warn, create a new one
 * When gh fails, the error's `partialState` names the PR if one was created anyway.
 * @returns {Promise<{url:string, created:boolean}>}
 */
export async function ensurePullRequest(gh, params, { logger } = {}) {
  const { repo, base, head, body } = params;
  const existing = await findPullRequests(gh, { repo, base, head });
  const open = existing.find((pr) => pr.state === 'OPEN');
  if (open) return { url: open.url, created: false };
  const merged = existing.find((pr) => pr.state === 'MERGED');
  if (merged) {
    throw new GitHubError(`Branch ${head} already has a merged pull request: ${merged.url}`, {
      hint: 'Release branches are single-use. Re-run to generate a new release branch.',
    });
  }
  if (existing.length) logger?.warn(`A closed pull request exists for ${head} -> ${base} (${existing[0].url}); creating a new one.`);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'release-cli-'));
  const bodyFile = path.join(dir, 'release-notes.md');
  try {
    await writeFile(bodyFile, body, { mode: 0o600, flag: 'wx' });
    const result = await gh.tryExec(buildCreateArgs({ ...params, bodyFile }));
    const out = result.stdout.trim();
    const url = out.split('\n').map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l)).pop();
    if (result.code === 0 && url) return { url, created: true };
    const error = result.code === 0
      ? new GitHubError(`"gh pr create" did not return a pull request URL (output: ${out || 'empty'}).`)
      : new GitHubError(`gh pr create failed: ${result.stderr.trim() || out || `exit ${result.code}`}`);
    throw Object.assign(error, { pullRequestUrl: url });
  } catch (cause) {
    const error = cause instanceof ReleaseError ? cause : new GitHubError(cause.message, { cause });
    error.partialState.push(...(await describeLeftover(gh, params, error.pullRequestUrl)));
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** gh can create the PR and then fail (adding labels or reviewers) or time out: find out which. */
async function describeLeftover(gh, params, knownUrl) {
  let url = knownUrl;
  try {
    url ??= (await findPullRequests(gh, params)).find((pr) => pr.state === 'OPEN')?.url;
  } catch {
    return [`A pull request for ${params.head} may have been created; check with: gh pr list --head ${params.head}`];
  }
  return url ? [`Pull request ${url} was created and left open. Finish it there (labels, reviewers, assignees) instead of re-running.`] : [];
}

const MERGED_FIELDS = 'number,url,state,headRefName,baseRefName,mergeCommit,mergedAt,body,isCrossRepository,author';

function parseJson(out, what) {
  try {
    return JSON.parse(out || 'null');
  } catch (cause) {
    throw new GitHubError(`Could not parse "${what}" output.`, { cause });
  }
}

/**
 * The merged release PR to publish: PR `number` when given (must be merged into `base`),
 * otherwise the most recently merged PR from a `<branchPrefix>/...` branch into `base`.
 * Only same-repository PRs qualify: a fork's author could name a branch `release/...` and
 * edit the description (and so the version marker) after the merge.
 * @returns {Promise<{number:number,url:string,headRefName:string,mergeCommit:{oid:string},body:string}>}
 */
export async function findMergedReleasePullRequest(gh, { repo, base, branchPrefix, number }) {
  if (number !== undefined) {
    const pr = parseJson(await gh.exec(['pr', 'view', String(number), '--repo', repo, '--json', MERGED_FIELDS]), 'gh pr view');
    if (!pr || pr.state !== 'MERGED') {
      throw new GitHubError(`Pull request #${number} is not merged (state: ${pr?.state ?? 'unknown'}).`, {
        hint: 'Merge the release pull request first, then publish.',
      });
    }
    if (pr.baseRefName !== base) {
      throw new GitHubError(`Pull request #${number} targets "${pr.baseRefName}", not "${base}".`);
    }
    if (pr.isCrossRepository !== false) {
      throw new GitHubError(`Pull request #${number} comes from a fork; only release branches in ${repo} can be published.`);
    }
    if (!pr.headRefName?.startsWith(`${branchPrefix}/`)) {
      throw new GitHubError(`Pull request #${number} is from "${pr.headRefName}", not a release branch (${branchPrefix}/*).`);
    }
    return pr;
  }
  const [latest] = await listMergedReleasePullRequests(gh, { repo, base, branchPrefix });
  if (!latest) {
    throw new GitHubError(`No merged release pull request (${branchPrefix}/* -> ${base}) found.`, {
      hint: 'Merge the release pull request first, or pass --pr <number>.',
    });
  }
  return latest;
}

/** Merged same-repository PRs from `<branchPrefix>/...` branches into `base`, newest merge first. */
export async function listMergedReleasePullRequests(gh, { repo, base, branchPrefix }) {
  const list = parseJson(
    await gh.exec(['pr', 'list', '--repo', repo, '--state', 'merged', '--base', base, '--json', MERGED_FIELDS, '--limit', '100']),
    'gh pr list',
  ) ?? [];
  return list
    .filter((pr) => pr.baseRefName === base && pr.isCrossRepository === false && pr.headRefName?.startsWith(`${branchPrefix}/`))
    .sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)));
}
