import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushBranch } from '../../src/git/branches.js';
import { GitClient } from '../../src/git/client.js';
import { runRelease } from '../../src/release/release-manager.js';
import { formatPlan } from '../../src/release/release-summary.js';
import { run } from '../../src/utils/command-runner.js';
import { CommandError } from '../../src/utils/errors.js';
import { createFixture, git, gitAt, makeConfig } from '../fixtures/repo.js';

const NOW = new Date(2026, 10, 19, 10, 30, 0);
const BRANCH = 'release/20261119-103000';

let fx;
beforeEach(() => {
  fx = createFixture();
});

const release = (over = {}, extra = {}) =>
  runRelease({ config: makeConfig(over), cwd: fx.work, now: NOW, yes: true, ...extra });

describe('ambiguous pushes', () => {
  const lostReply = ({ remoteDown = false } = {}) => {
    let pushed = false;
    return async (cmd, args, opts) => {
      if (pushed && remoteDown && args[0] === 'ls-remote') return { code: 128, stdout: '', stderr: 'unreachable' };
      const r = await run(cmd, args, opts);
      if (args[0] !== 'push') return r;
      pushed = true;
      throw new CommandError('git push timed out after 300s');
    };
  };
  it('reports the branch as pushed when the remote has it', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const err = await release({}, { runner: lostReply() }).catch((e) => e);
    const text = err.partialState.join('\n');
    expect(text).toMatch(/was pushed to "origin"/);
    expect(text).toContain(`git push origin --delete refs/heads/${BRANCH}`);
  });
  it('says it does not know when the remote cannot be asked', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const err = await release({}, { runner: lostReply({ remoteDown: true }) }).catch((e) => e);
    const text = err.partialState.join('\n');
    expect(text).toMatch(/may have been pushed/);
    expect(text).not.toMatch(/NOT pushed/);
    expect(text).toContain(`git push origin --delete refs/heads/${BRANCH}`);
  });
});

describe('squash dedup with unusual commit dates', () => {
  const squashCfg = { release: { productionMergeStyle: 'squash' }, options: { dryRun: true } };
  const squashTo = (date) => {
    fx.git('switch', '-q', 'main');
    fx.git('merge', '--squash', 'dev');
    gitAt(fx.work, date, 'commit', '-q', '-m', 'release: 1\n\n* feat!: released');
    fx.git('tag', 'v1.0.0');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('switch', '-q', 'dev');
  };
  it('still matches when a base commit is dated 1970', async () => {
    fx.commit('feat!: released', fx.work, { date: '2026-01-01T00:00:00Z' });
    squashTo('2026-01-02T00:00:00Z');
    fx.commit('fix: ancient', fx.work, { date: '1970-01-01T00:00:00Z' });
    fx.pushDev();
    const { plan } = await release(squashCfg);
    expect(plan.version.tag).toBe('v1.0.1');
    expect(plan.body).not.toContain('Released');
  });
  it('still finds a squash behind a production commit with an older date', async () => {
    fx.commit('feat!: released', fx.work, { date: '2026-01-01T00:00:00Z' });
    squashTo('2026-01-02T00:00:00Z');
    fx.git('switch', '-q', 'main');
    gitAt(fx.work, '2020-01-01T00:00:00Z', 'commit', '-q', '--allow-empty', '-m', 'chore: old clock');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('switch', '-q', 'dev');
    fx.commit('fix: new', fx.work, { date: '2026-01-03T00:00:00Z' });
    fx.pushDev();
    const { plan } = await release(squashCfg);
    expect(plan.version.tag).toBe('v1.0.1');
    expect(plan.body).not.toContain('Released');
  });
});

describe('version suggestion safety', () => {
  const dry = { options: { dryRun: true } };
  it('honours typeAliases in the bump', async () => {
    fx.git('tag', 'v1.2.3', 'main');
    fx.commit('feature: new export');
    fx.pushDev();
    const { plan } = await release({ ...dry, changelog: { typeAliases: { feature: 'feat' } } });
    expect(plan.version.tag).toBe('v1.3.0');
  });
  it('notes a suggested tag that is already taken, locally or on the remote', async () => {
    fx.git('tag', 'v1.2.3', 'main');
    fx.commit('fix: x');
    fx.pushDev();
    git(fx.remote, 'tag', 'v1.2.4', 'dev');
    expect((await release(dry)).plan.notes.join('\n')).toMatch(/Tag v1\.2\.4 already exists/);
    git(fx.remote, 'tag', '-d', 'v1.2.4');
    expect((await release(dry)).plan.notes.join('\n')).not.toMatch(/already exists/);
    fx.git('tag', 'v1.2.4', 'dev');
    expect((await release(dry)).plan.notes.join('\n')).toMatch(/Tag v1\.2\.4 already exists/);
  });
  it('reads tags even when git is set to print columns', async () => {
    fx.git('config', 'column.ui', 'always');
    for (const t of ['v1.0.0', 'v1.1.0', 'v1.2.0']) fx.git('tag', t, 'main');
    fx.commit('fix: x');
    fx.pushDev();
    expect((await release(dry)).plan.version.tag).toBe('v1.2.1');
  });
  it('shows no version in the PR text while the project has no version tag', async () => {
    fx.git('tag', '3.2.0', 'main');
    fx.commit('fix: x');
    fx.pushDev();
    expect((await release(dry)).plan.body).not.toContain('Version:');
    expect((await release({ ...dry, pullRequest: { title: 'Release {version}' } })).plan.body).toContain('Version: `v0.1.0`');
  });
});

describe('hostile commit messages', () => {
  it('cannot forge other commits or terminal output through control characters', async () => {
    const forged = `fix: ok\n\nbody\u001e\n${'a'.repeat(40)}\u001faaaaaaa\u001fMallory\u001f1\u001ffeat!: forged\u001b[2J`;
    fx.commit(forged);
    fx.commit('fix: red \u001b[31mtext');
    fx.pushDev();
    const { plan } = await release({ options: { dryRun: true } });
    expect(plan.commitCount).toBe(2);
    expect(plan.version.bump).toBe('patch');
    expect(formatPlan(plan)).not.toContain('\u001b');
  });
});

describe('early validation and notes', () => {
  it('dry-run rejects a changelog.file that is a directory', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    mkdirSync(path.join(fx.work, 'docs'));
    writeFileSync(path.join(fx.work, 'docs', 'a.md'), 'a');
    fx.git('add', '.');
    fx.commit('docs: a');
    fx.pushDev();
    await expect(release({ options: { dryRun: true }, changelog: { file: 'docs' } })).rejects.toThrow(/not a regular file/);
  });
  it('reminds to merge production back in merge mode, not in squash mode', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const note = /merge main back into dev/;
    expect((await release({ options: { dryRun: true } })).plan.notes.join('\n')).toMatch(note);
    expect((await release({ options: { dryRun: true }, release: { productionMergeStyle: 'squash' } })).plan.notes.join('\n')).not.toMatch(note);
  });
});

describe('confirmation and overwriting', () => {
  it('a declined confirmation changes nothing', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const before = fx.snapshot();
    const confirm = vi.fn(async () => false);
    await expect(release({ git: { fetchBeforeRelease: false } }, { yes: false, confirm })).rejects.toThrow(/Aborted by user/);
    expect(confirm).toHaveBeenCalledOnce();
    expect(fx.snapshot()).toEqual(before);
  });
  it('pushBranch never replaces a branch that has other commits', async () => {
    fx.git('branch', 'release/x', fx.init);
    git(fx.remote, 'branch', 'release/x', 'main');
    await expect(pushBranch(new GitClient({ cwd: fx.work }), 'origin', 'release/x')).rejects.toThrow(/rejected/);
    expect(git(fx.remote, 'rev-parse', 'release/x')).toBe(fx.shipped);
  });
});

describe('version bump and changelog filters', () => {
  const dry = { options: { dryRun: true } };
  it('hidden commits count for the bump, excluded ones do not', async () => {
    fx.git('tag', 'v1.2.3', 'main');
    fx.commit('feat: hidden');
    fx.pushDev();
    expect((await release({ ...dry, changelog: { hiddenTypes: ['feat'] } })).plan.version.tag).toBe('v1.3.0');
    fx.commit('fix: y');
    fx.commit('feat!: excluded');
    fx.pushDev();
    expect((await release({ ...dry, changelog: { exclude: ['^feat'] } })).plan.version.tag).toBe('v1.2.4');
  });
});

describe('changelog.file details', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('timezone utc applies to the branch name, the title and the changelog date', async () => {
    vi.stubEnv('TZ', 'Asia/Kolkata');
    for (const who of ['AUTHOR', 'COMMITTER']) {
      vi.stubEnv(`GIT_${who}_NAME`, 'Rel');
      vi.stubEnv(`GIT_${who}_EMAIL`, 'rel@example.test');
    }
    fx.commit('feat: x');
    fx.pushDev();
    const now = new Date('2026-11-18T20:00:00Z'); // already 19 November in Kolkata
    const result = await release({ release: { timezone: 'utc' }, changelog: { file: 'CHANGELOG.md' } }, { now });
    expect(result.branch).toBe('release/20261118-200000');
    expect(result.plan.title).toBe('Release: 18 November 2026');
    expect(fx.git('show', `${result.branch}:CHANGELOG.md`)).toContain('— 2026-11-18');
  });

  it('refuses to rewrite a file that is not UTF-8', async () => {
    writeFileSync(path.join(fx.work, 'CHANGELOG.md'), Buffer.from([0x23, 0x20, 0xe9, 0x0a]));
    fx.git('add', '.');
    fx.commit('docs: latin-1');
    fx.pushDev();
    await expect(release({ options: { dryRun: true }, changelog: { file: 'CHANGELOG.md' } })).rejects.toThrow(/not valid UTF-8/);
  });
});

describe('reading history whatever the Git configuration', () => {
  it('ignores log.showSignature', async () => {
    const sha = fx.commit('feat: x');
    fx.pushDev();
    fx.git('config', 'log.showSignature', 'true');
    const seen = [];
    const runner = (cmd, args, opts) => { seen.push(args); return run(cmd, args, opts); };
    const { plan } = await release({ options: { dryRun: true } }, { runner });
    expect(plan.body).toContain(`(${sha.slice(0, 7)})`);
    expect(seen.filter((a) => a[0] === 'log').every((a) => a.includes('--no-show-signature'))).toBe(true);
  });
  it('counts from a production version tag that only the remote has', async () => {
    git(fx.remote, 'tag', 'v1.2.3', 'main');
    fx.commit('fix: x');
    fx.pushDev();
    const { plan } = await release({ options: { dryRun: true } });
    expect(plan.version).toMatchObject({ previous: '1.2.3', tag: 'v1.2.4' });
  });
  it('an interrupt during a dry run is not reported as success', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const script = `
      import { runRelease } from ${JSON.stringify(path.resolve('src/release/release-manager.js'))};
      import { interrupt, run } from ${JSON.stringify(path.resolve('src/utils/command-runner.js'))};
      let last = 0;
      const runner = (cmd, args, opts) => {
        if (args[0] === 'ls-remote' && args.some((a) => a.includes('refs/heads/release/'))) { last = 1; interrupt('SIGTERM'); }
        return run(cmd, args, opts);
      };
      const config = JSON.parse(process.argv[1]);
      runRelease({ config, cwd: process.argv[2], runner }).then(() => console.log('ok'), (e) => console.log(e.exitCode, last));
    `;
    const config = JSON.stringify(makeConfig({ options: { dryRun: true } }));
    const r = await run('node', ['--input-type=module', '-e', script, config, fx.work]);
    expect(r.stdout.trim()).toBe('143 1');
  });
});

it('does not look up remote version tags one by one when the clone already has them', async () => {
  fx.git('switch', '-q', '-c', 'other', fx.init);
  fx.commit('feat: elsewhere');
  for (let i = 0; i < 5; i++) fx.git('tag', `v9.0.${i}`);
  fx.git('push', '-q', 'origin', '--tags');
  fx.git('switch', '-q', 'dev');
  fx.commit('fix: x');
  fx.pushDev();
  const other = fx.git('rev-parse', 'other');
  const lookups = [];
  const runner = (cmd, args, opts) => {
    if (args.some((a) => a.startsWith(other))) lookups.push(args);
    return run(cmd, args, opts);
  };
  const { plan } = await release({ options: { dryRun: true } }, { runner });
  expect(plan.version.previous).toBeNull();
  expect(lookups).toEqual([]);
});
