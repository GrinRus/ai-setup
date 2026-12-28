import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const excludedNames = new Set([
  '.git', '.hg', '.svn', 'CVS', 'node_modules', '.DS_Store', '.gitignore',
  '.npmignore', '.npmrc', '.gitmodules', '.lock-wscript', 'npm-debug.log',
]);
const metadata = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':');

function packagePath(value) {
  if (typeof value !== 'string' || !value || path.isAbsolute(value) || value.includes('\\') ||
      value.includes('\0') || /[*?\[\]{}!]/u.test(value)) throw new Error('Unsupported package file declaration.');
  const normalized = value.replace(/\/+$/u, '');
  if (!normalized || normalized.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Unsupported package file declaration.');
  }
  return normalized;
}

/**
 * Enumerate the actual package payload based on this package's explicit files
 * manifest. The package check compares this list to npm's packed file list.
 * Paths returned by this helper are relative and never printed by the CLI.
 */
export async function collectBuildFiles(root = defaultRoot, manifest) {
  const info = manifest ?? JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  if (!Array.isArray(info.files)) throw new Error('Package file manifest is unavailable.');
  const selected = new Set(['package.json']);
  for (const name of info.files) selected.add(packagePath(name));
  if (typeof info.main === 'string') selected.add(packagePath(info.main));
  if (typeof info.bin === 'string') selected.add(packagePath(info.bin));
  else if (info.bin && typeof info.bin === 'object' && !Array.isArray(info.bin)) {
    for (const value of Object.values(info.bin)) selected.add(packagePath(value));
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && /^(?:readme|licen[cs]e|copying)(?:\.[^/]+)?$/iu.test(entry.name)) selected.add(entry.name);
  }
  const result = new Set();
  async function visit(relative) {
    const parts = relative.split('/');
    const name = parts.at(-1);
    if (excludedNames.has(name) || name.startsWith('._')) return;
    const target = path.join(root, ...parts);
    let stat;
    try { stat = await lstat(target); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) throw new Error('A package payload path is a symbolic link.');
    if (stat.isDirectory()) {
      for (const entry of await readdir(target)) await visit(relative + '/' + entry);
    } else if (stat.isFile()) result.add(relative);
    else throw new Error('A package payload path is not a regular file.');
  }
  for (const name of selected) await visit(name);
  return [...result].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/**
 * Compute a content identity independent of checkout path, npm prefix, file
 * timestamps and permissions. Individual metadata stamps are used only to
 * detect a file changing while it is being read.
 */
export async function inspectBuild(root = defaultRoot) {
  const manifestBytes = await readFile(path.join(root, 'package.json'));
  const manifest = JSON.parse(manifestBytes);
  if (typeof manifest.name !== 'string' || !manifest.name ||
      typeof manifest.version !== 'string' || !manifest.version) {
    throw new Error('Package identity is unavailable.');
  }
  const files = await collectBuildFiles(root, manifest);
  if (!files.includes('package.json')) throw new Error('Package identity is unavailable.');
  const digest = createHash('sha256');
  digest.update('ai-setup-package-content-v1\0');
  const observed = [];
  const length = value => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64BE(BigInt(value));
    digest.update(buffer);
  };
  length(files.length);
  for (const file of files) {
    const bytes = Buffer.from(file);
    length(bytes.length);
    digest.update(bytes);
    const target = path.join(root, ...file.split('/'));
    const beforePath = await lstat(target, { bigint: true });
    if (!beforePath.isFile() || beforePath.isSymbolicLink()) throw new Error('Package content changed while inspecting it.');
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const before = await handle.stat({ bigint: true });
      if (metadata(before) !== metadata(beforePath)) throw new Error('Package content changed while inspecting it.');
      length(before.size);
      for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk);
      const after = await handle.stat({ bigint: true });
      if (metadata(before) !== metadata(after) ||
          metadata(after) !== metadata(await lstat(target, { bigint: true }))) {
        throw new Error('Package content changed while inspecting it.');
      }
      observed.push([target, metadata(after)]);
    } finally { await handle.close(); }
  }
  if (!(await readFile(path.join(root, 'package.json'))).equals(manifestBytes) ||
      JSON.stringify(await collectBuildFiles(root, manifest)) !== JSON.stringify(files)) {
    throw new Error('Package content changed while inspecting it.');
  }
  for (const [target, before] of observed) {
    if (metadata(await lstat(target, { bigint: true })) !== before) {
      throw new Error('Package content changed while inspecting it.');
    }
  }
  return { name: manifest.name, version: manifest.version, build: { algorithm: 'sha256', digest: digest.digest('hex') } };
}
