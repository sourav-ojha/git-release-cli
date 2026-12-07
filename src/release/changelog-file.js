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
 * Put the new section at the top of a changelog: below an H1 title when the file has one,
 * otherwise before everything. A missing file gets a `# Changelog` title.
 */
export function insertSection(existing, section) {
  if (existing === null) return `# Changelog\n\n${section}`;
  const lines = existing.split('\n');
  if (lines[0].startsWith('# ')) {
    let i = 1;
    while (i < lines.length && lines[i].trim() === '') i += 1;
    const rest = lines.slice(i).join('\n');
    return `${lines[0]}\n\n${section}${rest ? `\n${rest}` : ''}`;
  }
  return existing.trim() === '' ? section : `${section}\n${existing}`;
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
