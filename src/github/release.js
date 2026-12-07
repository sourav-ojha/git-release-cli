import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitHubError } from '../utils/errors.js';

/**
 * Create a GitHub release for an existing pushed tag (`--verify-tag` refuses to create the tag).
 * Notes go through a private temp file that is always removed.
 * @returns {Promise<string>} release URL
 */
export async function createGitHubRelease(gh, { repo, tag, title, notes }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'release-cli-'));
  const notesFile = path.join(dir, 'release-notes.md');
  try {
    await writeFile(notesFile, notes, { mode: 0o600, flag: 'wx' });
    const out = await gh.exec(['release', 'create', tag, '--repo', repo, '--verify-tag', '--title', title, '--notes-file', notesFile]);
    const url = out.split('\n').map((l) => l.trim()).filter(Boolean).pop();
    if (!url || !/^https?:\/\//.test(url)) {
      throw new GitHubError(`"gh release create" did not return a release URL (output: ${out || 'empty'}).`);
    }
    return url;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
