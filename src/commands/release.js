import path from 'node:path';
import { configPathFromOptions } from '../config/discover.js';
import { loadConfig } from '../config/loader.js';
import { runRelease } from '../release/release-manager.js';
import { confirm } from '../utils/prompt.js';

/** Build config overrides from commander options, honoring only values the user actually passed. */
export function overridesFromOptions(opts, sourceOf = () => 'cli') {
  const passed = (key) => sourceOf(key) === 'cli';
  return {
    baseBranch: opts.baseBranch,
    productionBranch: opts.productionBranch,
    dryRun: passed('dryRun') ? opts.dryRun : undefined,
    pushBranch: passed('push') ? opts.push : undefined,
    createPullRequest: passed('pr') ? opts.pr : undefined,
  };
}

export async function releaseCommand(opts, { logger, sourceOf, cwd = process.cwd(), runner, github, now } = {}) {
  const workDir = opts.cwd ? path.resolve(cwd, opts.cwd) : cwd;
  const configFile = await configPathFromOptions(opts, { cwd: workDir, logger, runner });
  const { config, path: configPath } = await loadConfig(configFile, { cwd, overrides: overridesFromOptions(opts, sourceOf) });
  logger.debug(`config: ${configPath}`);
  return runRelease({
    config, cwd: workDir, commit: opts.commit, logger, yes: Boolean(opts.yes), confirm, runner, github, now,
    notesFile: opts.notesFile ? path.resolve(cwd, opts.notesFile) : undefined,
  });
}

/** Machine-readable summary printed by `release --json`. */
export function releaseJson(result) {
  return {
    ok: true,
    dryRun: result.dryRun,
    branch: result.branch,
    cutoff: result.cutoff,
    head: result.head ?? result.cutoff,
    commitCount: result.plan.commitCount,
    version: result.version,
    title: result.plan.title,
    pushed: Boolean(result.pushed),
    pullRequest: result.pullRequest ?? null,
    notesFile: result.notesFile ?? null,
    warnings: result.plan.notes ?? [],
  };
}
