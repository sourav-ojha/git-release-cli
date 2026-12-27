import { GitHubError } from '../utils/errors.js';
import { withTempFile } from '../utils/temp-file.js';

/**
 * Create a GitHub release for an existing pushed tag (`--verify-tag` refuses to create the tag).
 * @returns {Promise<string>} release URL
 */
export async function createGitHubRelease(gh, { repo, tag, title, notes }) {
  const out = await withTempFile('release-notes.md', notes, (file) =>
    gh.exec(['release', 'create', tag, '--repo', repo, '--verify-tag', '--title', title, '--notes-file', file]));
  const url = out.split('\n').map((l) => l.trim()).filter(Boolean).pop();
  if (!url || !/^https?:\/\//.test(url)) {
    throw new GitHubError(`"gh release create" did not return a release URL (output: ${out || 'empty'}).`);
  }
  return url;
}
