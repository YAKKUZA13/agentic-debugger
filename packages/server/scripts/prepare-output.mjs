import { lstat, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const root = await realpath(join(import.meta.dirname, '..'));
const dir = join(root, 'dist');
const existing = await lstat(dir).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (existing) {
  const resolved = await realpath(dir);
  if (!existing.isDirectory() || existing.isSymbolicLink() || resolved !== dir || dirname(resolved) !== root) {
    throw new Error('The server dist directory must be a regular directory inside the package');
  }
  await rm(resolved, { recursive: true, force: false });
}
