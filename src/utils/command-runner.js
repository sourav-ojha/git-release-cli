import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { CommandError, InterruptedError, MissingBinaryError } from './errors.js';

const DEFAULT_TIMEOUT_MS = 120_000;

const running = new Set();
const interruption = new AbortController();

/** Aborted once `interrupt` was called; its reason is an InterruptedError. */
export const interruptSignal = interruption.signal;

/**
 * Stop the running programs and refuse to start new ones, so the command in progress fails
 * through its normal error path and can still report what it left behind.
 */
export function interrupt(signal) {
  interruption.abort(new InterruptedError(signal, os.constants.signals[signal]));
  for (const stop of running) stop();
}

/**
 * How long to wait for more output once a program has ended. A helper it started (a background
 * process of a Git hook, for example) can hold the pipes open for much longer.
 */
const PIPE_GRACE_MS = 2000;
const PIPE_GRACE_STOPPED_MS = 500;

/** Git and gh can print a remote URL with its credentials ("git@", a plain SSH user, is kept). */
const redact = (text) => text.replace(/(:\/\/)(?!git@)[^\s/]+@/g, '$1***@');

/**
 * Run a program without a shell. Arguments are always passed as an array.
 * Resolves with { stdout, stderr, code } for ANY exit code; callers decide
 * whether a non-zero code is an error. Rejects for spawn failures and timeouts.
 */
export function run(command, args = [], { cwd, input, timeout = DEFAULT_TIMEOUT_MS, env } = {}) {
  return new Promise((resolve, reject) => {
    if (interruptSignal.aborted) throw interruptSignal.reason;
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (cause) {
      reject(new CommandError(`Failed to start ${command}: ${cause.message}`, { command, args, cause }));
      return;
    }

    let exited = false;
    let stopping = false;
    let pipeTimer;
    const closePipesIn = (ms) => {
      clearTimeout(pipeTimer);
      // setImmediate: read what has already arrived before giving up on the rest
      pipeTimer = setTimeout(() => setImmediate(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }), ms);
    };
    const stop = () => {
      stopping = true;
      if (exited) {
        closePipesIn(PIPE_GRACE_STOPPED_MS);
        return;
      }
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    };

    running.add(stop);
    const out = [];
    const err = [];
    let timedOut = false;
    let settled = false;
    const timer = timeout
      ? setTimeout(() => {
          if (exited) return; // it finished in time; only its output is being awaited
          timedOut = true;
          stop();
        }, timeout)
      : null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      running.delete(stop);
      clearTimeout(pipeTimer);
      if (timer) clearTimeout(timer);
      fn(value);
    };

    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.stdin.on('error', () => {});
    child.on('error', (cause) => {
      if (cause.code === 'ENOENT' && cwd && !existsSync(cwd)) {
        finish(reject, new CommandError(`Working directory does not exist: ${cwd}`, { command, args, cause }));
      } else if (cause.code === 'ENOENT') {
        finish(reject, new MissingBinaryError(command));
      } else {
        finish(reject, new CommandError(`Failed to run ${command}: ${cause.message}`, { command, args, cause }));
      }
    });
    child.on('exit', () => {
      exited = true;
      closePipesIn(stopping ? PIPE_GRACE_STOPPED_MS : PIPE_GRACE_MS);
    });
    child.on('close', (code, signal) => {
      if (interruptSignal.aborted && code !== 0) {
        finish(reject, interruptSignal.reason);
        return;
      }
      if (timedOut) {
        finish(
          reject,
          new CommandError(`${command} ${args[0] ?? ''} timed out after ${Math.round(timeout / 1000)}s`, {
            command,
            args,
          }),
        );
        return;
      }
      finish(resolve, {
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: redact(Buffer.concat(err).toString('utf8')),
        code: code ?? (signal ? 128 : 1),
      });
    });

    child.stdin.end(input ?? '');
  });
}
