import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitHubError } from '../utils/errors.js';
import { formatLongDate } from '../utils/date.js';

/** Replace {date}, {branch}, {commit}, {version}. Unknown placeholders are rejected by the config schema. */
export function renderTitle(template, { date, branch, commit, version = '', utc = false }) {
  const values = { date: formatLongDate(date, { utc }), branch, commit, version };
  return template.replace(/\{(date|branch|commit|version)\}/g, (_m, key) => values[key]);
}

/** Build `gh pr create` arguments (pure; no shell strings). */
export function buildCreateArgs({ repo, base, head, title, bodyFile, draft, labels = [], reviewers = [], assignees = [] }) {
  const args = ['pr', 'create'];
  if (repo) args.push('--repo', repo);
  args.push('--base', base, '--head', head, '--title', title, '--body-file', bodyFile);
  if (draft) args.push('--draft');
  for (const l of labels) args.push('--label', l);
  for (const r of reviewers) args.push('--reviewer', r);
  for (const a of assignees) args.push('--assignee', a);
  return args;
}

/**
 * Find PRs with this head/base in any state.
 * @returns {Promise<{number:number,url:string,state:string}[]>}
 */
export async function findPullRequests(gh, { repo, base, head }) {
  const args = ['pr', 'list'];
  if (repo) args.push('--repo', repo);
  args.push('--head', head, '--base', base, '--state', 'all', '--json', 'number,url,state,headRefName,baseRefName', '--limit', '20');
  const out = await gh.exec(args);
  let list;
  try {
    list = JSON.parse(out || '[]');
  } catch (cause) {
    throw new GitHubError('Could not parse "gh pr list" output.', { cause });
  }
  return list.filter((pr) => pr.headRefName === head && pr.baseRefName === base);
}

/**
 * Create a PR unless an open one exists.
 * - open PR: reused, nothing created
 * - merged PR for this head: refuse
 * - closed PR: warn, create a new one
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
    const out = await gh.exec(buildCreateArgs({ ...params, bodyFile }));
    const url = out.split('\n').map((l) => l.trim()).filter(Boolean).pop();
    if (!url || !/^https?:\/\//.test(url)) {
      throw new GitHubError(`"gh pr create" did not return a pull request URL (output: ${out || 'empty'}).`);
    }
    return { url, created: true };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
  const list = parseJson(
    await gh.exec(['pr', 'list', '--repo', repo, '--state', 'merged', '--base', base, '--json', MERGED_FIELDS, '--limit', '100']),
    'gh pr list',
  ) ?? [];
  const candidates = list
    .filter((pr) => pr.baseRefName === base && pr.isCrossRepository === false && pr.headRefName?.startsWith(`${branchPrefix}/`))
    .sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)));
  if (!candidates.length) {
    throw new GitHubError(`No merged release pull request (${branchPrefix}/* -> ${base}) found.`, {
      hint: 'Merge the release pull request first, or pass --pr <number>.',
    });
  }
  return candidates[0];
}
