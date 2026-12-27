#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { Command, CommanderError, InvalidArgumentError } from 'commander';
import { configCommand } from './commands/config.js';
import { initCommand } from './commands/init.js';
import { publishCommand, publishJson } from './commands/publish.js';
import { releaseCommand, releaseJson } from './commands/release.js';
import { interrupt, interruptSignal } from './utils/command-runner.js';
import { createLogger } from './utils/logger.js';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

const program = new Command();
program.name('release-cli').description(pkg.description).version(pkg.version).exitOverride();

/** npx passes on a Ctrl-C that the terminal has already sent to every process. */
const REPEATED_SIGNAL_MS = 1000;
let interruptedAt;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!interruptSignal.aborted) {
      interruptedAt = Date.now();
      interrupt(signal);
    } else if (Date.now() - interruptedAt > REPEATED_SIGNAL_MS) {
      process.exit(interruptSignal.reason.exitCode); // asked again: do not wait for the report
    }
  });
}

const printFailure = (error) => process.stdout.write(`${JSON.stringify({
  ok: false, error: error.message, step: error.step ?? null, hint: error.hint ?? null, partialState: error.partialState ?? [],
})}\n`);

let logger = createLogger();
/**
 * Run a command action. With `--json` (when `toJson` is given) all human output goes to stderr
 * and stdout gets exactly one JSON line: the result, or `{ ok: false, ... }` on failure.
 */
const wrap = (fn, toJson) => async (...args) => {
  const cmd = args[args.length - 1];
  const opts = cmd.opts();
  const json = Boolean(toJson && opts.json);
  logger = createLogger({ verbose: Boolean(opts.verbose), ...(json ? { out: process.stderr, color: Boolean(process.stderr.isTTY) && !process.env.NO_COLOR } : {}) });
  try {
    const result = await fn(opts, cmd);
    if (json) process.stdout.write(`${JSON.stringify(toJson(result))}\n`);
  } catch (error) {
    reportError(error);
    process.exitCode = error.exitCode ?? 1;
    if (json) printFailure(error);
  }
};

function parsePullRequestNumber(value) {
  if (!/^[1-9]\d*$/.test(value)) throw new InvalidArgumentError('--pr must be a pull request number.');
  return Number(value);
}

function reportError(error) {
  const known = typeof error.exitCode === 'number';
  logger.error(known ? error.message : `Unexpected error: ${error.message}`);
  if (error.step) logger.error(`Failed at step: ${error.step}`);
  if (error.hint) logger.info(`  Hint: ${error.hint}`);
  if (error.partialState?.length) {
    logger.warn('PARTIAL STATE — the release did not complete:');
    for (const line of error.partialState) logger.warn(`  - ${line}`);
  }
  if (logger.verbose && error.stack) logger.debug(error.stack);
}

program
  .command('release')
  .description('Create a release branch, release notes and a pull request (dry-run is the safe default)')
  .option('--config <path>', 'path to the JSON configuration file (default: release.config.json at the repository root)')
  .option('--commit <hash>', 'release cutoff commit (default: latest of the base branch)')
  .option('--base-branch <name>', 'override release.baseBranch')
  .option('--production-branch <name>', 'override release.productionBranch')
  .option('--dry-run', 'preview only; change nothing')
  .option('--no-dry-run', 'perform the release even if the config enables dryRun')
  .option('--no-push', 'do not push the release branch (implies --no-pr)')
  .option('--no-pr', 'do not create a pull request')
  .option('-y, --yes', 'skip the confirmation prompt')
  .option('-C, --cwd <path>', 'repository directory (default: current directory)')
  .option('--notes-file <path>', 'also write the full release notes (Markdown) to this file')
  .option('--json', 'print a JSON result on stdout (human output goes to stderr)')
  .option('--verbose', 'print debug output')
  .action(wrap((opts, cmd) => releaseCommand(opts, { logger, sourceOf: (k) => cmd.getOptionValueSource(k) }), releaseJson));

program
  .command('publish')
  .description('After the release PR is merged: tag its merge commit with the suggested version and create a GitHub release (dry-run is the safe default)')
  .option('--config <path>', 'path to the JSON configuration file (default: release.config.json at the repository root)')
  .option('--pr <number>', 'publish this merged pull request (default: the latest merged release PR)', parsePullRequestNumber)
  .option('--dry-run', 'preview only; change nothing')
  .option('--no-dry-run', 'perform the publish even if the config enables dryRun')
  .option('-y, --yes', 'skip the confirmation prompt')
  .option('-C, --cwd <path>', 'repository directory (default: current directory)')
  .option('--json', 'print a JSON result on stdout (human output goes to stderr)')
  .option('--verbose', 'print debug output')
  .action(wrap((opts, cmd) => publishCommand(opts, { logger, sourceOf: (k) => cmd.getOptionValueSource(k) }), publishJson));

program
  .command('init')
  .description('Write a starter release.config.json to the current directory')
  .option('-o, --output <path>', 'output file', 'release.config.json')
  .option('--force', 'overwrite an existing file without asking')
  .option('--verbose', 'print debug output')
  .action(wrap((opts) => initCommand(opts, { logger })));

program
  .command('config')
  .description('Validate and print the effective configuration')
  .option('--config <path>', 'path to the JSON configuration file (default: release.config.json at the repository root)')
  .option('-C, --cwd <path>', 'repository directory used to find the default configuration')
  .option('--verbose', 'print debug output')
  .action(wrap((opts) => configCommand(opts, { logger })));

try {
  await program.parseAsync(process.argv);
} catch (error) {
  // Commander has already printed its message (usage error, --help or --version).
  if (!(error instanceof CommanderError)) throw error;
  process.exitCode = error.exitCode;
  if (error.exitCode !== 0 && process.argv.includes('--json')) printFailure(error);
}
