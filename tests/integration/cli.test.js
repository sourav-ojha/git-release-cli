import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createFixture } from '../fixtures/repo.js';

const exec = promisify(execFile);
const CLI = path.resolve('src/cli.js');
const FAKE = path.resolve('tests/fixtures/fake-gh');

const cli = (args, { cwd, env } = {}) =>
  exec('node', [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: '1', ...env } }).then(
    (r) => ({ code: 0, ...r }),
    (e) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
  );

function writeConfig(dir, cfg) {
  const file = path.join(dir, 'cfg.json');
  writeFileSync(file, JSON.stringify(cfg));
  return file;
}

describe('release-cli binary', () => {
  it('runs a dry run using an external config from another directory', async () => {
    const fx = createFixture();
    fx.commit('feat: hello');
    fx.pushDev();
    const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
    const cfg = writeConfig(cfgDir, { release: { baseBranch: 'dev', productionBranch: 'main' } });
    const r = await cli(['release', '--config', cfg, '-C', fx.work]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('DRY RUN');
    expect(r.stdout).toContain('Hello');
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });

  it('does a real release with --no-dry-run --yes and prints the PR URL', async () => {
    const fx = createFixture();
    fx.commit('fix: hello');
    fx.pushDev();
    const cfg = writeConfig(fx.root, { release: { baseBranch: 'dev', productionBranch: 'main' } });
    const r = await cli(['release', '--config', cfg, '-C', fx.work, '--no-dry-run', '--yes'], {
      env: { PATH: `${FAKE}${path.delimiter}${process.env.PATH}` },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('https://github.com/acme/widgets/pull/42');
    expect(fx.git('branch', '--list', 'release/*')).toMatch(/release\//);
  });

  it('exits 2 with a clear message on invalid config', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
    const cfg = writeConfig(dir, { release: { baseBranch: 'dev', productionBrnach: 'main' } });
    const r = await cli(['release', '--config', cfg]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/productionBrnach|productionBranch/);
  });

  it('requires --config and never falls back to another file', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
    writeConfig(dir, {});
    writeFileSync(path.join(dir, 'release.config.json'), '{}');
    const r = await cli(['release'], { cwd: dir });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/--config/);
  });

  it('discovers release.config.json at the repository root', async () => {
    const fx = createFixture();
    fx.commit('feat: hello');
    fx.pushDev();
    const cfg = { release: { baseBranch: 'dev', productionBranch: 'main' }, git: { requireCleanWorkingTree: false } };
    writeFileSync(path.join(fx.work, 'release.config.json'), JSON.stringify(cfg));
    const sub = path.join(fx.work, 'sub');
    mkdirSync(sub);
    const r = await cli(['release'], { cwd: sub });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Using configuration ${path.join(realpathSync(fx.work), 'release.config.json')}`);
    expect(r.stdout).toContain('DRY RUN');
    const c = await cli(['config', '-C', fx.work]);
    expect(c.code).toBe(0);
    expect(c.stdout).toContain('"baseBranch": "dev"');
  });

  it('only uses release.config.json at the repository root, nowhere else', async () => {
    const fx = createFixture();
    const cfg = JSON.stringify({ release: { baseBranch: 'dev', productionBranch: 'main' } });
    writeFileSync(path.join(fx.root, 'release.config.json'), cfg); // parent of the repository
    mkdirSync(path.join(fx.work, 'sub'));
    writeFileSync(path.join(fx.work, 'sub', 'release.config.json'), cfg); // subdirectory
    const r = await cli(['release', '--json'], { cwd: path.join(fx.work, 'sub') });
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/--config is required/) });
  });

  it('--json prints one JSON object on stdout and the plan on stderr', async () => {
    const fx = createFixture();
    fx.commit('feat: hello');
    fx.pushDev();
    const cfg = writeConfig(fx.root, { release: { baseBranch: 'dev', productionBranch: 'main' }, options: { createPullRequest: false } });
    const r = await cli(['release', '--config', cfg, '-C', fx.work, '--json']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ ok: true, dryRun: true, commitCount: 1, pushed: false, pullRequest: null, notesFile: null });
    expect(out.branch).toMatch(/^release\//);
    expect(out.version).toMatchObject({ next: '0.1.0', tag: 'v0.1.0' });
    expect(out.head).toBe(out.cutoff);
    expect(out.warnings).toContainEqual(expect.stringMatching(/Dry-run does not fetch/));
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    expect(r.stderr).toContain('RELEASE PLAN');
  });

  it('--json reports failures as ok:false with the exit code unchanged', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
    const cfg = writeConfig(dir, { release: { baseBranch: 'dev', productionBrnach: 'main' } });
    const r = await cli(['release', '--config', cfg, '--json']);
    expect(r.code).toBe(2);
    const out = JSON.parse(r.stdout);
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/productionBrnach/);
    expect(out.partialState).toEqual([]);
  });

  it('--notes-file writes the full release notes', async () => {
    const fx = createFixture();
    fx.commit('feat: hello');
    fx.pushDev();
    const cfg = writeConfig(fx.root, { release: { baseBranch: 'dev', productionBranch: 'main' }, options: { createPullRequest: false } });
    const notes = path.join(fx.root, 'out', 'notes.md');
    const r = await cli(['release', '--config', cfg, '-C', fx.work, '--notes-file', notes, '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).notesFile).toBe(notes);
    expect(readFileSync(notes, 'utf8')).toMatch(/^## Features\n\n- Hello/);
  });

  it('publish --help lists its options', async () => {
    const r = await cli(['publish', '--help']);
    expect(r.code).toBe(0);
    for (const opt of ['--config', '--pr <number>', '--no-dry-run', '--yes', '--cwd']) expect(r.stdout).toContain(opt);
  });

  it('publish dry-run prints the plan and creates no tag', async () => {
    const fx = createFixture();
    fx.commit('feat: hello');
    fx.pushDev();
    fx.git('switch', '-q', 'main');
    fx.git('merge', '-q', '--no-ff', '-m', 'merge', 'dev');
    fx.git('push', '-q', 'origin', 'main');
    const sha = fx.git('rev-parse', 'HEAD');
    fx.git('switch', '-q', 'dev');
    const cfg = writeConfig(fx.root, { release: { baseBranch: 'dev', productionBranch: 'main' } });
    const pr = { number: 5, url: 'https://github.com/acme/widgets/pull/5', state: 'MERGED', headRefName: 'release/x', baseRefName: 'main', mergeCommit: { oid: sha }, mergedAt: '2026-11-20T00:00:00Z', isCrossRepository: false, body: '<!-- release-cli:version=0.2.0 -->\nnotes' };
    const r = await cli(['publish', '--config', cfg, '-C', fx.work], {
      env: { PATH: `${FAKE}${path.delimiter}${process.env.PATH}`, GH_FAKE_PR_LIST: JSON.stringify([pr]) },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('PUBLISH PLAN — DRY RUN');
    expect(r.stdout).toContain(`v0.2.0 at ${sha}`);
    expect(fx.git('tag', '--list')).toBe('');
    const j = await cli(['publish', '--config', cfg, '-C', fx.work, '--json'], {
      env: { PATH: `${FAKE}${path.delimiter}${process.env.PATH}`, GH_FAKE_PR_LIST: JSON.stringify([pr]) },
    });
    expect(JSON.parse(j.stdout)).toEqual({
      ok: true, dryRun: true, version: { previous: null, next: '0.2.0' }, tag: 'v0.2.0', sha, pullRequestNumber: 5, pullRequestUrl: pr.url, releaseUrl: null,
      warnings: [expect.stringMatching(/Dry-run does not fetch/)],
    });
  });

  it('--json reports usage errors as JSON too', async () => {
    for (const args of [['release', '--json', '--bogus'], ['publish', '--json', '--pr', 'abc'], ['release', '--json', '--commit']]) {
      const r = await cli(args);
      expect(r.code).toBe(1);
      expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/\S/), partialState: [] });
    }
    const plain = await cli(['release', '--bogus']);
    expect(plain.stdout).toBe('');
    expect(plain.stderr).toMatch(/unknown option '--bogus'/);
  });

  it('--json lists the partial state and cleanup commands of a failed release', async () => {
    const fx = createFixture();
    fx.commit('feat: hello');
    fx.pushDev();
    const cfg = writeConfig(fx.root, { release: { baseBranch: 'dev', productionBranch: 'main' } });
    const r = await cli(['release', '--config', cfg, '-C', fx.work, '--no-dry-run', '--yes', '--json'], {
      env: { PATH: `${FAKE}${path.delimiter}${process.env.PATH}`, GH_FAKE_CREATE: 'fail' },
    });
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).partialState.join('\n')).toMatch(/git branch -D release\/[\s\S]*git push origin --delete refs\/heads\/release\//);
  });

  it('names a missing -C directory instead of blaming the configuration', async () => {
    const r = await cli(['release', '-C', '/nonexistent-dir']);
    expect(r.stderr).toMatch(/directory does not exist: \/nonexistent-dir/);
  });

  it.runIf(process.platform !== 'win32')('an interrupt after the push still reports what was left behind', async () => {
    const fx = createFixture();
    fx.commit('feat: hello');
    fx.pushDev();
    const cfg = writeConfig(fx.root, { release: { baseBranch: 'dev', productionBranch: 'main' } });
    const child = spawn('node', [CLI, 'release', '--config', cfg, '-C', fx.work, '--no-dry-run', '--yes', '--json'], {
      env: { ...process.env, PATH: `${FAKE}${path.delimiter}${process.env.PATH}`, GH_FAKE_CREATE: 'hang' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => {
      const waiting = !/Pushed release\//.test(stderr);
      stderr += d;
      // twice: npx passes on a signal that the terminal has already sent to this process
      if (waiting && /Pushed release\//.test(stderr)) setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGTERM'), 5); }, 1500);
    });
    const [code, signal] = await new Promise((resolve) => { child.on('close', (...ended) => resolve(ended)); });
    // The second signal can land while Node is already exiting, after the report was written, and
    // then ends the process itself. A shell sees 143 (128 + SIGTERM) in both cases.
    expect(signal ?? code).toBe(signal ? 'SIGTERM' : 143);
    const out = JSON.parse(stdout);
    expect(out.error).toMatch(/Interrupted/);
    expect(out.partialState.join('\n')).toMatch(/was pushed to "origin"/);
    expect(out.partialState.join('\n')).toMatch(/may have been created/);
  });

  it('publish rejects a non-numeric --pr', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
    const cfg = writeConfig(dir, { release: { baseBranch: 'dev', productionBranch: 'main' } });
    const r = await cli(['publish', '--config', cfg, '--pr', 'abc']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/--pr/);
  });

  it('init refuses to overwrite without confirmation', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'init-'));
    expect((await cli(['init'], { cwd: dir })).code).toBe(0);
    const again = await cli(['init'], { cwd: dir });
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/already exists|terminal/);
    expect((await cli(['init', '--force'], { cwd: dir })).code).toBe(0);
  });
});
