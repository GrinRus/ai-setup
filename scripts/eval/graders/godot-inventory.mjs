import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = process.env.EVAL_PROJECT_ROOT;
if (!project || !isAbsolute(project)) throw new Error('EVAL_PROJECT_ROOT must name an absolute project directory');
const script = fileURLToPath(new URL('./godot-inventory.gd', import.meta.url));
const run = spawnSync('godot', ['--headless', '--path', project, '--script', script],
  { cwd: project, encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024 });
if (run.error) throw run.error;
process.stdout.write(run.stdout);
process.stderr.write(run.stderr);
const totals = /^GODOT_GRADER passed=(\d+) failed=(\d+)$/mu.exec(run.stdout);
if (run.status !== 0 || !totals || Number(totals[1]) !== 17 || Number(totals[2]) !== 0
  || /(?:SCRIPT )?ERROR:/u.test(run.stdout + run.stderr)) process.exitCode = 1;
