import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const reference = JSON.parse(await readFile(new URL('./herdr-reference.json', import.meta.url), 'utf8'));
const models = reference.models.map(model => model.physicalModel);
const counters = () => ({ sessions: 0, answers: 0, errors: 0, mismatches: 0 });

// Only inspect the supplied OMP session and its adjacent directory. OMP also
// writes change logs in that directory and can store unrelated runs next to it.
async function* histories(file, main = true) {
  yield { file, main };
  const directory = file.slice(0, -'.jsonl'.length);
  let entries;
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid session directory');
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (path.extname(entry.name) !== '.jsonl') continue;
    if (!entry.isFile()) throw new Error('Invalid session file');
    yield* histories(path.join(directory, entry.name), false);
  }
}

export async function inspectSession(mainFile, { scenario } = {}) {
  // Changing authors in B13 does not grant subagents or helper calls another model.
  const author = Object.hasOwn(reference.additionalMainAuthors, scenario)
    ? reference.additionalMainAuthors[scenario].physicalModel : undefined;
  const mainModels = author ? [...models, author] : models;
  const result = {
    status: 'invalid-data', main: counters(), child: counters(),
    helpers: { records: 0, answers: 0, mismatches: 0, mismatchedAnswers: 0 },
    answersByModel: Object.fromEntries(mainModels.map(id => [id, 0])),
  };
  const sessions = new Map();
  try {
    const root = path.resolve(mainFile);
    if (path.extname(root) !== '.jsonl' || !(await lstat(root)).isFile()) return result;
    for await (const { file, main } of histories(root)) {
      const role = main ? result.main : result.child;
      const input = createReadStream(file);
      let header = false, changesOnly = false;
      try {
        for await (const line of createInterface({ input, crlfDelay: Infinity })) {
          if (!line.trim()) continue;
          const row = JSON.parse(line);
          if (!main && !header && row.type === 'change' && path.basename(file) === 'changes.jsonl') {
            changesOnly = true;
            continue;
          }
          if (changesOnly) return result;
          if (row.type === 'session') {
            if (header || !row.id || (!main && typeof row.parentSession !== 'string')) return result;
            sessions.set(file, main ? null : path.resolve(path.dirname(file), row.parentSession));
            role.sessions++;
            header = true;
          }
          // The native task agent can ask a separate judge to select effort.
          // These requests never appear as assistant turns, even in children.
          if (row.type === 'model_usage') {
            if (!header || !Number.isFinite(row.usage?.output) || row.usage.output < 0) return result;
            result.helpers.records++;
            if (row.usage.output > 0) result.helpers.answers++;
            if (row.provider !== reference.provider || !models.includes(row.model)) {
              result.helpers.mismatches++;
              if (row.usage.output > 0) result.helpers.mismatchedAnswers++;
            }
            continue;
          }
          if (row.type !== 'message' || row.message?.role !== 'assistant') continue;
          if (!header) return result;
          const { provider, model, usage, stopReason } = row.message;
          if (stopReason === 'error' || stopReason === 'aborted') role.errors++;
          if (!Number.isFinite(usage?.output) || usage.output < 0) return result;
          if (!usage.output) continue;
          role.answers++;
          if (provider === reference.provider && (main ? mainModels : models).includes(model)) result.answersByModel[model]++;
          else role.mismatches++;
        }
      } finally {
        input.destroy();
      }
      if (!header && !changesOnly) return result;
    }
    // Validate ancestry without opening arbitrary paths from the transcript.
    for (const file of sessions.keys()) {
      const visited = new Set();
      let current = file;
      while (current !== root) {
        if (visited.has(current) || !sessions.has(current)) return result;
        visited.add(current);
        current = sessions.get(current);
      }
    }
    result.status = result.main.mismatches || result.child.mismatches || result.helpers.mismatches ? 'mismatch'
      : result.main.answers ? 'passed' : 'no-answers';
  } catch {
    // Do not echo paths, prompts, tool data or provider errors from private runs.
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const scoped = args.length === 3 && args[0] === '--scenario' && Object.hasOwn(reference.additionalMainAuthors, args[1]);
  if (!scoped && (args.length !== 1 || args[0].startsWith('--'))) {
    process.stderr.write('Usage: node scripts/eval/check-herdr-reference.mjs [--scenario B13] <main.jsonl>\n');
    process.exitCode = 2;
  } else {
    const result = await inspectSession(args.at(-1), { scenario: scoped ? args[1] : undefined });
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = result.status === 'passed' ? 0 : 1;
  }
}
