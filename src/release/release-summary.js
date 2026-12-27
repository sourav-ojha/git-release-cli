import { renderTitle } from '../github/pull-request.js';
import { formatVersionMarker } from './version.js';

/** GitHub rejects PR bodies over 65,536 characters; keep a margin. */
export const MAX_PR_BODY = 60000;

const truncationFooter = (omitted, total) =>
  `_Release notes truncated: ${omitted} of ${total} lines omitted to fit GitHub's pull request size limit._`;

/**
 * PR description: a short header plus the release notes. Notes that would push the body past
 * `maxLength` are cut at a line boundary and a footer says how many lines were left out.
 * The version is always recorded in a hidden marker; `showVersion` also prints it.
 * @returns {{body: string, truncated: boolean}}
 */
export function buildPullRequestBody({ branch, base, production, cutoff, commitCount, markdown, version, showVersion = Boolean(version) }, { maxLength = MAX_PR_BODY } = {}) {
  const header = [
    ...(version ? [formatVersionMarker(version.next)] : []),
    `Release branch \`${branch}\` cut from \`${base}\` at \`${cutoff.slice(0, 12)}\`, targeting \`${production}\`.`,
    `${commitCount} commit${commitCount === 1 ? '' : 's'} since \`${production}\`.`,
    ...(showVersion ? [`Version: \`${version.tag}\``] : []),
  ].join('\n');
  const full = `${header}\n\n${markdown}\n`;
  if (full.length <= maxLength) return { body: full, truncated: false };

  const lines = markdown.split('\n');
  const footer = truncationFooter(lines.length, lines.length); // widest footer: at most this long
  let budget = maxLength - header.length - 2 - footer.length; // header + blank line + footer
  const kept = [];
  for (const line of lines) {
    const cost = line.length + 2; // line + newline, plus the blank line before the footer on the first one
    if (cost > budget) break;
    kept.push(line);
    budget -= line.length + 1;
  }
  const tail = truncationFooter(lines.length - kept.length, lines.length);
  const body = `${header}\n\n${kept.length ? `${kept.join('\n')}\n\n` : ''}${tail}`;
  return { body: body.slice(0, maxLength), truncated: true };
}

export function plannedOperations(plan) {
  const { config, branch, cutoff, title } = plan;
  const reviewers = plan.reviewers ?? config.pullRequest.reviewers;
  const { remote } = config.git;
  const ops = [];
  if (config.git.fetchBeforeRelease) ops.push(`git fetch ${remote}`);
  if (plan.changelogFile) {
    ops.push(`commit "${plan.changelogCommitMessage}" updating ${plan.changelogFile} on top of ${cutoff.slice(0, 12)} (temporary index; checkout untouched)`);
    ops.push(`git branch --no-track ${branch} <that commit>`);
  } else {
    ops.push(`git branch --no-track ${branch} ${cutoff}`);
  }
  if (config.options.pushBranch) ops.push(`git push --no-follow-tags --set-upstream ${remote} refs/heads/${branch}:refs/heads/${branch}`);
  if (config.options.createPullRequest) {
    const pr = config.pullRequest;
    const extra = [
      pr.draft ? '--draft' : '',
      ...pr.labels.map((l) => `--label ${JSON.stringify(l)}`),
      ...reviewers.map((r) => `--reviewer ${r}`),
      ...pr.assignees.map((a) => `--assignee ${a}`),
    ].filter(Boolean);
    ops.push(
      `gh pr create --base ${config.release.productionBranch} --head ${branch} --title ${JSON.stringify(title)} --body-file <generated>${extra.length ? ` ${extra.join(' ')}` : ''}`,
    );
  }
  return ops;
}

export function formatPlan(plan) {
  const { config, repoRoot, baseSha, productionSha, cutoff, cutoffSource, commitCount, branch, title, body, dryRun, notes = [], reviewers } = plan;
  const { remote } = config.git;
  const lines = [
    dryRun ? 'RELEASE PLAN — DRY RUN (no changes will be made)' : 'RELEASE PLAN',
    '',
    `  Repository:  ${repoRoot}`,
    `  Base:        ${config.release.baseBranch} (${remote}/${config.release.baseBranch} @ ${baseSha.slice(0, 12)})`,
    `  Production:  ${config.release.productionBranch} (${remote}/${config.release.productionBranch} @ ${productionSha.slice(0, 12)})`,
    `  Cutoff:      ${cutoff} (${cutoffSource})`,
    ...(plan.version ? [`  Version:     ${formatVersionChange(plan.version, config.release.tagPrefix)}`] : []),
    `  Commits:     ${commitCount} in ${config.release.productionBranch}..cutoff`,
    `  New branch:  ${branch}`,
    `  PR:          ${config.options.createPullRequest ? `${branch} -> ${config.release.productionBranch}${config.pullRequest.draft ? ' (draft)' : ''}` : 'not requested'}`,
    '',
    dryRun ? 'Operations that would run:' : 'Operations:',
    ...plannedOperations({ config, branch, cutoff, title, reviewers, changelogFile: plan.changelogFile, changelogCommitMessage: plan.changelogCommitMessage }).map((op, i) => `  ${i + 1}. ${op}`),
  ];
  if (config.options.createPullRequest) lines.push('', `PR title: ${title}`);
  lines.push('', config.options.createPullRequest ? 'PR description:' : 'Release notes:', '', ...body.split('\n').map((l) => `  | ${l}`));
  if (notes.length) lines.push('', ...notes.map((n) => `Note: ${n}`));
  return lines.join('\n');
}

function formatVersionChange({ previous, tag, bump }, tagPrefix) {
  if (previous === null) return `(none) -> ${tag} (initial)`;
  return `${tagPrefix}${previous} -> ${tag} (${bump ?? 'no changes'})`;
}

export function formatFinalSummary({ branch, cutoff, commitCount, pushed, pullRequest, config }) {
  const lines = [
    'Release prepared:',
    `  Branch:   ${branch} @ ${cutoff.slice(0, 12)} (${commitCount} commits)`,
    `  Pushed:   ${pushed ? `yes (${config.git.remote})` : 'no'}`,
  ];
  if (pullRequest) lines.push(`  PR:       ${pullRequest.url}${pullRequest.created ? '' : ' (already existed)'}`);
  else lines.push('  PR:       not created');
  return lines.join('\n');
}

export { renderTitle };
