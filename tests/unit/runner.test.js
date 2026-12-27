import { PassThrough } from 'node:stream';
import { confirm } from '../../src/utils/prompt.js';
import { describe, expect, it } from 'vitest';
import { run } from '../../src/utils/command-runner.js';

describe('command runner', () => {
  it('passes args verbatim without a shell', async () => {
    const r = await run(process.execPath, ['-e', 'console.log(process.argv[1])', '$(echo pwned); `x` | y']);
    expect(r.stdout.trim()).toBe('$(echo pwned); `x` | y');
  });
  it('returns non-zero codes without throwing', async () => {
    expect((await run(process.execPath, ['-e', 'process.exit(3)'])).code).toBe(3);
  });
  it('feeds stdin', async () => {
    const r = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hi' });
    expect(r.stdout).toBe('hi');
  });
  it('rejects on missing binary', async () => {
    await expect(run('no-such-binary-xyz', [])).rejects.toThrow(/not found on PATH/);
  });
  it('rejects on timeout', async () => {
    await expect(run(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { timeout: 200 })).rejects.toThrow(/timed out/);
  });
});

describe('run: failures that must not leak or hang', () => {
  it('redacts credentials that a program prints in a URL', async () => {
    const r = await run('node', ['-e', "console.error('fatal: http://TOKEN@host/x and https://u:p@host/y and ssh://git@host/z and https://u:p@ss@host/q')"]);
    expect(r.stderr.trim()).toBe('fatal: http://***@host/x and https://***@host/y and ssh://git@host/z and https://***@host/q');
  });
  it('redacts long output without URLs quickly', async () => {
    const started = Date.now();
    await run('node', ['-e', "process.stderr.write('a.'.repeat(200000))"]);
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it.runIf(process.platform !== 'win32')('returns the result when a background helper of a finished program keeps the pipes open', async () => {
    const started = Date.now();
    const r = await run('sh', ['-c', 'echo done; sleep 8 & exit 0'], { timeout: 300 });
    expect(r).toMatchObject({ code: 0, stdout: 'done\n' });
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it.runIf(process.platform !== 'win32')('a timeout ends the wait even when a grandchild keeps the pipes open', async () => {
    const started = Date.now();
    await expect(run('sh', ['-c', 'sleep 8 & wait'], { timeout: 300 })).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('confirm', () => {
  it('Ctrl-C at the prompt is an interrupt with exit code 130', async () => {
    const tty = () => Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, columns: 80 });
    const input = tty();
    const answer = confirm('Go?', { input, output: tty() }).catch((e) => e);
    setTimeout(() => input.write('\u0003'), 20);
    expect(await answer).toMatchObject({ exitCode: 130, message: 'Interrupted (SIGINT).' });
  });
});
