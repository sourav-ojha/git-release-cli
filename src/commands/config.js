import path from 'node:path';
import { configPathFromOptions } from '../config/discover.js';
import { loadConfig } from '../config/loader.js';

/** Print the validated effective configuration. Config holds no secrets (unknown keys are rejected). */
export async function configCommand(opts, { logger, cwd = process.cwd() } = {}) {
  const workDir = opts.cwd ? path.resolve(cwd, opts.cwd) : cwd;
  const configFile = await configPathFromOptions(opts, { cwd: workDir, logger });
  const { config, path: configPath } = await loadConfig(configFile, { cwd });
  logger.info(`# ${configPath}`);
  logger.info(JSON.stringify(config, null, 2));
  return config;
}
