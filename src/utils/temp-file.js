import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Call `use(path)` with a private temp file holding `content`; the file is always removed. */
export async function withTempFile(name, content, use) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'release-cli-'));
  try {
    const file = path.join(dir, name);
    await writeFile(file, content, { mode: 0o600, flag: 'wx' });
    return await use(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
