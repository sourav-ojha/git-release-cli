import path from 'node:path';
import { loadConfig } from '../config/loader.js';
import { runPublish } from '../release/publish-manager.js';
import { confirm } from '../utils/prompt.js';

export async function publishCommand(opts, { logger, sourceOf = () => 'cli', cwd = process.cwd(), runner, github } = {}) {
  const workDir = opts.cwd ? path.resolve(cwd, opts.cwd) : cwd;
  const overrides = { dryRun: sourceOf('dryRun') === 'cli' ? opts.dryRun : undefined };
  const { config, path: configPath } = await loadConfig(opts.config, { cwd, overrides });
  logger.debug(`config: ${configPath}`);
  return runPublish({ config, cwd: workDir, pr: opts.pr, logger, yes: Boolean(opts.yes), confirm, runner, github });
}
