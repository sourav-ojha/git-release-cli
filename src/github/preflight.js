import { GitHubError } from '../utils/errors.js';

/**
 * Verify, before anything is created or pushed, that the labels, reviewers and assignees
 * a pull request will use exist. `gh pr create` fails on any of them only after the push.
 * Team reviewers ("org/team") are not verified; "@me" needs no check.
 * @returns {Promise<{warnings: string[], reviewers: string[]}>} `reviewers` excludes the PR author
 */
export async function assertPullRequestTargets(gh, { repo, labels = [], reviewers = [], assignees = [] }) {
  const warnings = [];
  let missingLabels = [];
  if (labels.length) {
    const existing = new Set((await gh.listLabels(repo)).map((l) => l.toLowerCase()));
    missingLabels = labels.filter((l) => !existing.has(l.toLowerCase()));
  }

  // GitHub refuses a review request from the PR's own author, so drop that reviewer.
  let effectiveReviewers = reviewers;
  if (reviewers.some((r) => !r.includes('/'))) {
    const me = (await gh.currentLogin()).toLowerCase();
    effectiveReviewers = reviewers.filter((r) => {
      if (r.toLowerCase() !== me) return true;
      warnings.push(`Reviewer "${r}" is the pull request author; skipped.`);
      return false;
    });
  }

  const users = [];
  for (const r of effectiveReviewers) {
    if (r.includes('/')) warnings.push(`Team reviewer "${r}" not verified.`);
    else users.push(r);
  }
  for (const a of assignees) if (a !== '@me') users.push(a);

  const unknownUsers = [];
  for (const login of [...new Set(users)]) {
    if (!(await gh.isAssignable(repo, login))) unknownUsers.push(login);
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
