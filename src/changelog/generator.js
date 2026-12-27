import { categorize } from './categorizer.js';
import { parseCommits } from './parser.js';

export const EMPTY_NOTES = '_No changes in this release._';

const ISSUE_REF = /(^|[\s(])#(\d+)(?=$|[\s),.:;!?\]])/g;

function formatItem(commit, { includeAuthors, repoUrl }) {
  const scope = commit.scope ? `**${commit.scope}:** ` : '';
  const author = includeAuthors && commit.author ? ` — ${commit.author}` : '';
  const link = (text) => (repoUrl ? text.replace(ISSUE_REF, `$1[#$2](${repoUrl}/issues/$2)`) : text);
  const hash = repoUrl ? `[${commit.shortHash}](${repoUrl}/commit/${commit.hash})` : commit.shortHash;
  const lines = [`- ${scope}${link(commit.subject)} (${hash})${author}`];
  for (const note of commit.breakingNotes) {
    const [first, ...rest] = link(note).split('\n');
    lines.push(`  - **BREAKING:** ${first}`);
    for (const line of rest) if (line.trim()) lines.push(`    ${line.trim()}`);
  }
  return lines.join('\n');
}

/**
 * Render categorized Markdown release notes from raw git commits.
 * `exclude` (regex sources, tested against the first line) drops commits entirely; hidden types
 * only leave the notes, and stay in `commits` (they still count for the version bump).
 * @returns {{markdown: string, sections: object[], commits: object[], excluded: number}}
 */
export function generateChangelog(rawCommits, {
  includeAuthors = false, exclude = [], hiddenTypes = [], headings = {}, typeAliases = {}, repoUrl = null,
} = {}) {
  const patterns = exclude.map((p) => new RegExp(p));
  const included = rawCommits.filter((c) => !patterns.some((re) => re.test(c.message.split('\n')[0].trim())));
  const excluded = rawCommits.length - included.length;
  const parsed = parseCommits(included);
  const sections = categorize(parsed, { typeAliases, headings, hiddenTypes });
  if (sections.length === 0) return { markdown: EMPTY_NOTES, sections, commits: parsed, excluded };
  const markdown = sections
    .map((s) => `## ${s.heading}\n\n${s.commits.map((c) => formatItem(c, { includeAuthors, repoUrl })).join('\n')}`)
    .join('\n\n');
  return { markdown, sections, commits: parsed, excluded };
}
