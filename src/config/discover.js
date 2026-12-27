import { access } from 'node:fs/promises';
import path from 'node:path';
import { GitClient } from '../git/client.js';
import { ConfigError, GitError } from '../utils/errors.js';

export const DEFAULT_CONFIG_FILE = 'release.config.json';

/**
 * Find `release.config.json` at the root of the repository containing `cwd`.
 * Only that one file is considered: no other directories, no other names.
 * @returns {Promise<string>} absolute path
 */
export async function discoverConfigPath({ cwd = process.cwd(), runner } = {}) {
  const notFound = () =>
    new ConfigError('No configuration file given (--config is required).', {
      hint: `Pass --config <path>, or add ${DEFAULT_CONFIG_FILE} at the repository root. Run "release-cli init" to create a starter file.`,
    });
  const root = await new GitClient({ cwd, runner }).tryExec(['rev-parse', '--show-toplevel']);
  if (root.code !== 0) {
    if (/not a git repository/i.test(root.stderr)) throw notFound();
    // e.g. "detected dubious ownership": the file may be there, but Git refuses the repository
    throw new GitError(`Could not find the repository root: ${root.stderr.trim() || `exit ${root.code}`}`);
  }
  const candidate = path.join(root.stdout.trim(), DEFAULT_CONFIG_FILE);
  try {
    await access(candidate);
  } catch {
    throw notFound();
  }
  return candidate;
}

/** `--config` when given, otherwise the discovered file (logged so the user sees which one). */
export async function configPathFromOptions(opts, { cwd, logger, runner }) {
  if (opts.config) return opts.config;
  const found = await discoverConfigPath({ cwd, runner });
  logger.step(`Using configuration ${found}`);
  return found;
}
