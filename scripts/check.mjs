import { readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));

async function modules(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (['.git', 'node_modules', '.agent-flow', '.ai-setup-local'].includes(entry.name)) continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await modules(target));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(target);
  }
  return files.sort();
}

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', shell: false });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

try {
  const files = await modules(root);
  for (const file of files) {
    const code = await run(['--check', file]);
    if (code !== 0) throw new Error(`Syntax check failed: ${path.relative(root, file)}`);
  }
  process.stdout.write(`Syntax checked ${files.length} JavaScript modules. OMP's TypeScript wrapper requires its host for live validation.\n`);
  process.exitCode = await run(['--test']);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
