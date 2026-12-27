import { remoteRepositories } from '../git/remote-url.js';
import { GitHubError } from '../utils/errors.js';

/**
 * Refuse when a push would not reach the repository `gh` works on (typically `origin` is a fork
 * and gh's default is the upstream): the PR or release would be created on the other one. A
 * remote may push to mirrors as well, so one matching push URL is enough. When a push URL names no
 * hosted repository (a local path, or a host rewritten by url.*.insteadOf), the fetch URL decides.
 */
export async function assertRemoteIsRepository(gh, git, { remote, repo }) {
  const { fetch, push } = await remoteRepositories(git, remote);
  const ghHost = gh.host?.replace(/:\d+$/, '').toLowerCase();
  const sameHost = ({ host }) => !ghHost || host.toLowerCase() === ghHost;
  const isRepository = async (r) => {
    if (!sameHost(r)) return false;
    const same = (name) => name?.toLowerCase() === repo.toLowerCase();
    return same(r.slug) || same(await gh.canonicalRepository(r.slug)); // renamed
  };
  const refuse = (r) => {
    const [theirs, ours] = sameHost(r) ? [r.slug, repo] : [`${r.host}/${r.slug}`, `${gh.host}/${repo}`];
    throw new GitHubError(`Remote "${remote}" is ${theirs}, but gh uses ${ours}.`, {
      hint: 'Run "gh repo set-default" to pick the repository of the remote, or set git.remote to the matching remote. A remote can also have separate push URLs: see "git remote -v".',
    });
  };

  for (const r of push) {
    if (r && (await isRepository(r))) return;
  }
  if (push.length && push.every(Boolean)) refuse(push[0]);
  if (fetch && !(await isRepository(fetch))) refuse(fetch);
}

/**
 * Verify, before anything is created or pushed, that the labels, reviewers and assignees
 * a pull request will use exist. `gh pr create` fails on any of them only after the push.
 * Only a definite "does not exist" is an error; what cannot be checked (a token without access,
 * an older gh) is a warning. Team reviewers ("org/team") and handles that gh expands itself
 * ("@copilot") are not verified; "@me" needs no check.
 * @returns {Promise<{warnings: string[], reviewers: string[]}>} `reviewers` excludes the PR author
 */
export async function assertPullRequestTargets(gh, { repo, labels = [], reviewers = [], assignees = [] }) {
  const warnings = [];
  let missingLabels = [];
  if (labels.length) {
    try {
      const existing = new Set((await gh.listLabels(repo)).map((l) => l.toLowerCase()));
      missingLabels = labels.filter((l) => !existing.has(l.toLowerCase()));
    } catch (e) {
      warnings.push(`Labels not verified: ${e.message}`);
    }
  }

  // GitHub refuses a review request from the PR's own author, so drop that reviewer.
  let effectiveReviewers = reviewers;
  if (reviewers.some(isLogin)) {
    try {
      const me = (await gh.currentLogin()).toLowerCase();
      effectiveReviewers = reviewers.filter((r) => {
        if (r.toLowerCase() !== me) return true;
        warnings.push(`Reviewer "${r}" is the pull request author; skipped.`);
        return false;
      });
    } catch (e) {
      // GITHUB_TOKEN and GitHub App tokens have no user, so they cannot be a configured reviewer
      warnings.push(`Could not tell whether a reviewer is the pull request author: ${e.message}`);
    }
  }

  for (const r of effectiveReviewers) if (r.includes('/')) warnings.push(`Team reviewer "${r}" not verified.`);
  const users = new Set([...effectiveReviewers, ...assignees].filter((u) => u !== '@me' && !u.includes('/')));
  const unknownUsers = [];
  for (const user of users) {
    if (!isLogin(user)) {
      warnings.push(`"${user}" not verified.`);
      continue;
    }
    try {
      if (!(await gh.isAssignable(repo, user))) unknownUsers.push(user);
    } catch (e) {
      warnings.push(`"${user}" not verified: ${e.message}`);
    }
  }

  if (missingLabels.length || unknownUsers.length) {
    const parts = [];
    if (missingLabels.length) parts.push(`Missing labels: ${missingLabels.join(', ')}`);
    if (unknownUsers.length) parts.push(`unknown users: ${unknownUsers.join(', ')}`);
    throw new GitHubError(`Pull request settings do not match ${repo}. ${parts.join('; ')}.`, {
      hint: 'Create the labels (gh label create <name>) or fix pullRequest.* in the config. Users must be able to be assigned in the repository.',
    });
  }
  return { warnings, reviewers: effectiveReviewers };
}

/** A plain GitHub login, not a team ("org/team") or a handle gh expands ("@me", "@copilot"). */
const isLogin = (name) => !name.includes('/') && !name.startsWith('@');
