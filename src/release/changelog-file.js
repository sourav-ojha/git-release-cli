import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitError } from '../utils/errors.js';
import { formatTimestamp } from '../utils/date.js';

/**
 * `## <tag> — YYYY-MM-DD` followed by the notes, ending with one newline. The notes' own
 * headings move one level down so the file outline stays release -> section.
 */
export function formatSection({ tag, date, utc = false, markdown }) {
  const nested = markdown.trimEnd().replace(/^(#{1,5}) /gm, '#$1 ');
  return `## ${tag} — ${formatTimestamp(date, 'YYYY-MM-DD', { utc })}\n\n${nested}\n`;
}

/**
 * Add the new section above the older ones: before the first heading below the title and
 * introduction, but after an "Unreleased" section, which stays on top. The title is a leading
 * level-1 heading that does not name a release. A file without headings gets the section first;
 * a missing file is created with a `# Changelog` title.
 * The file's line endings are kept.
 */
export function insertSection(existing, section) {
  if (existing === null) return `# Changelog\n\n${section}`;
  if (existing.trim() === '') return section;
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const lines = existing.split(/\r?\n/);
  const headings = headingLines(lines);
  if (headings.length === 0) headings.push(0);
  else if (isTitle(lines[headings[0]])) headings.shift();
  if (/^## \[?unreleased\b/i.test(lines[headings[0]] ?? '')) {
    headings.shift();
    while (headings.length && !lines[headings[0]].startsWith('## ')) headings.shift();
  }
  const at = headings[0] ?? lines.length;
  const before = lines.slice(0, at).join('\n').trimEnd();
  const after = lines.slice(at).join('\n');
  const text = `${before ? `${before}\n\n` : ''}${section}${after ? `\n${after}` : ''}`;
  return eol === '\n' ? text : text.replace(/\n/g, eol);
}

/** "# Changelog" or "# Changes in 2.x", but not a release such as "# [1.1.0](…)" or "# 2024-02-01". */
function isTitle(line) {
  const text = line.replace(/\]\([^)]*\)/g, ']'); // a link target can contain any word
  return /^\uFEFF?# /.test(text) && (/change|history|release notes/i.test(text) || !/\d+\.\d|\d{4}-\d{2}-\d{2}/.test(text));
}

/** Indexes of Markdown `#` headings, ignoring fenced code blocks and HTML comments. */
function headingLines(lines) {
  const found = [];
  let fenced = false;
  let commented = false;
  lines.forEach((line, i) => {
    if (commented) commented = !line.includes('-->');
    else if (!fenced && /^\uFEFF? {0,3}<!--(?!.*-->)/.test(line)) commented = true;
    else if (/^ {0,3}(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced && /^\uFEFF?#{1,6} /.test(line)) found.push(i);
  });
  return found;
}

/** Current content of `file` at `commit`, its mode, or null when the file does not exist there. */
export async function readFileAt(git, commit, file) {
  const ls = await git.exec(['ls-tree', commit, '--', file]);
  if (!ls) return null;
  const [meta] = ls.split('\t');
  const [mode, type, blob] = meta.split(' ');
  // Only plain files: a symlink (120000) is also a blob, but its content is the link target.
  if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
    throw new GitError(`changelog.file "${file}" is not a regular file at ${commit.slice(0, 12)}.`);
  }
  const r = await git.tryExec(['cat-file', 'blob', blob]);
  if (r.code !== 0) throw new GitError(`Could not read ${file} at ${commit.slice(0, 12)}: ${r.stderr.trim()}`);
  const size = Number(await git.exec(['cat-file', '-s', blob]));
  if (Buffer.byteLength(r.stdout, 'utf8') !== size) {
    throw new GitError(`changelog.file "${file}" is not valid UTF-8; refusing to rewrite it.`);
  }
  return { content: r.stdout, mode };
}

/**
 * Create (but do not reference) a commit on top of `parent` that sets `file` to `content`.
 * Uses a throwaway index, so the working tree, the real index and HEAD are untouched.
 * @returns {Promise<string>} new commit SHA
 */
export async function createFileCommit(git, { parent, file, content, mode = '100644', message }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'release-cli-index-'));
  const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    await git.exec(['read-tree', parent], { env });
    const blob = await git.exec(['hash-object', '-w', '--stdin'], { input: content });
    await git.exec(['update-index', '--add', '--cacheinfo', `${mode},${blob},${file}`], { env });
    const tree = await git.exec(['write-tree'], { env });
    return await git.exec(['commit-tree', tree, '-p', parent, '-m', message]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
