import path from 'node:path';
import { configPathFromOptions } from '../config/discover.js';
import { loadConfig } from '../config/loader.js';
import { runPublish } from '../release/publish-manager.js';
import { confirm } from '../utils/prompt.js';

export async function publishCommand(opts, { logger, sourceOf = () => 'cli', cwd = process.cwd(), runner, github } = {}) {
  const workDir = opts.cwd ? path.resolve(cwd, opts.cwd) : cwd;
  const overrides = { dryRun: sourceOf('dryRun') === 'cli' ? opts.dryRun : undefined };
  const configFile = await configPathFromOptions(opts, { cwd: workDir, logger, runner });
  const { config, path: configPath } = await loadConfig(configFile, { cwd, overrides });
  logger.debug(`config: ${configPath}`);
  return runPublish({ config, cwd: workDir, pr: opts.pr, logger, yes: Boolean(opts.yes), confirm, runner, github });
}

/** Machine-readable summary printed by `publish --json`. */
export function publishJson(result) {
  return {
    ok: true,
    dryRun: result.dryRun,
    version: result.version,
    tag: result.tag,
    sha: result.sha,
    pullRequestNumber: result.pullRequest.number,
    pullRequestUrl: result.pullRequest.url,
    releaseUrl: result.releaseUrl ?? null,
    warnings: result.notes ?? [],
  };
}
