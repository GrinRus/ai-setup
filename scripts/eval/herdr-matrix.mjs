import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const evaluationDir = 'docs/development/evaluations';
const planPath = `${evaluationDir}/2026-12-15-live-plan.md`;
const evidencePath = 'scripts/eval/herdr-matrix-evidence.json';
const jsonOutput = `${evaluationDir}/2026-12-28-matrix.metrics.json`;
const markdownOutput = `${evaluationDir}/2026-12-28-matrix.md`;
const statuses = new Set(['passed', 'partial', 'blocked', 'failed', 'deferred']);
const coverages = new Set(['full', 'partial']);
const triggers = new Set(['none', 'controlled', 'natural', 'unknown']);

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function pointerValue(value, pointer) {
  requireCondition(typeof pointer === 'string' && pointer.startsWith('/'), `Invalid pointer ${pointer}`);
  return pointer.slice(1).split('/').reduce((part, segment) => {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    requireCondition(part !== null && typeof part === 'object' && Object.hasOwn(part, key), `Missing pointer ${pointer}`);
    return part[key];
  }, value);
}

function countBy(rows, get) {
  const counts = {};
  for (const row of rows) {
    const key = get(row);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function identifiesScenario(entry, observation) {
  if (!entry || typeof entry !== 'object') return false;
  const identity = entry.scenario ?? entry.case ?? entry.id;
  if (typeof identity !== 'string') return false;
  if (observation.evidenceCase) return identity === observation.evidenceCase;
  return identity === observation.id || identity.startsWith(`${observation.id}-`);
}

async function loadSource(name, directory = root) {
  requireCondition(typeof name === 'string' && /^[a-zA-Z0-9._-]+\.(?:json|md)$/.test(name), `Invalid source ${name}`);
  const content = await readFile(path.join(directory, evaluationDir, name), 'utf8');
  return name.endsWith('.json') ? JSON.parse(content) : content;
}

/** Build the ledger without changing or combining the original campaign results. */
export async function buildMatrix({ directory = root, manifest } = {}) {
  const read = relative => readFile(path.join(directory, relative), 'utf8');
  const input = manifest ?? JSON.parse(await read(evidencePath));
  requireCondition(input.schemaVersion === 1 && Array.isArray(input.sources) && Array.isArray(input.observations), 'Invalid matrix manifest');
  const target = input.targetBuild;
  requireCondition(target && target.algorithm === 'sha256' && /^[a-f0-9]{64}$/.test(target.digest), 'Invalid target build');
  const targetInstallation = pointerValue(await loadSource(target.source, directory), target.pointer);
  requireCondition(targetInstallation.version === target.version && targetInstallation.build?.algorithm === target.algorithm && targetInstallation.build?.digest === target.digest, 'Target build does not match source');

  const matches = [...(await read(planPath)).matchAll(/^\| ([A-Z]\d\d) \| (P[012]) \| ([^|\n]+) \|/gm)];
  requireCondition(matches.length === 150 && new Set(matches.map(match => match[1])).size === 150, 'Plan must contain exactly 150 distinct scenarios');
  const rows = new Map(matches.map(([, id, priority, mode]) => [id, { id, priority, mode, historical: null, observations: [] }]));
  requireCondition(input.sources.length > 0 && new Set(input.sources).size === input.sources.length, 'Invalid historical sources');
  for (const source of input.sources) {
    const campaign = await loadSource(source, directory);
    requireCondition(Array.isArray(campaign.results), `Missing historical results in ${source}`);
    const seen = new Set();
    for (const [index, result] of campaign.results.entries()) {
      const row = rows.get(result.id);
      requireCondition(row && !seen.has(result.id), `Unknown or duplicated ${result.id} in ${source}`);
      requireCondition(statuses.has(result.status) && result.priority === row.priority && result.mode === row.mode, `Invalid historical result ${result.id} in ${source}`);
      requireCondition(typeof result.note === 'string' && result.note.trim() && typeof result.evidence === 'string' && result.evidence.trim(), `Missing evidence ${result.id} in ${source}`);
      seen.add(result.id);
      row.historical = {
        status: result.status, source, pointer: `/results/${index}`, date: campaign.date,
        version: campaign.build?.version ?? null, note: result.note, evidence: result.evidence,
      };
    }
  }
  for (const row of rows.values()) requireCondition(row.historical, `Missing historical result ${row.id}`);

  for (const observation of input.observations) {
    const row = rows.get(observation.id);
    requireCondition(row && coverages.has(observation.coverage) && triggers.has(observation.trigger), `Invalid observation ${observation.id}`);
    requireCondition(typeof observation.date === 'string' && typeof observation.note === 'string' && observation.note.trim() && typeof observation.limits === 'string' && observation.limits.trim(), `Incomplete observation ${observation.id}`);
    requireCondition(observation.build === null || /^[a-f0-9]{64}$/.test(observation.build), `Invalid observation build ${observation.id}`);
    if (observation.rollupStatus !== undefined) {
      requireCondition((observation.rollupStatus === 'passed' && observation.coverage === 'full') || (observation.rollupStatus === 'partial' && observation.coverage === 'partial'), `Unsupported rollup ${observation.id}`);
    }
    const source = await loadSource(observation.source, directory);
    if (observation.pointer !== null) {
      const pointed = pointerValue(source, observation.pointer);
      const entries = Array.isArray(pointed) ? pointed : [pointed];
      const evidence = entries.filter(entry => identifiesScenario(entry, observation));
      requireCondition(evidence.length > 0, `Pointer does not identify ${observation.id}`);
      if (observation.coverage === 'full') {
        requireCondition(evidence.every(entry => entry.passed !== false && entry.coverage !== 'partial'),
          `Evidence does not support full coverage for ${observation.id}`);
      }
    }
    else requireCondition(typeof source === 'string', `A JSON source needs a pointer for ${observation.id}`);
    if (observation.build !== null) {
      requireCondition(pointerValue(source, observation.buildPointer ?? '/installation/build/digest') === observation.build, `Build does not match observation ${observation.id}`);
    }
    row.observations.push(observation);
  }
  const scenarios = [...rows.values()].map(row => {
    const rollup = row.observations.filter(item => item.rollupStatus).at(-1);
    const current = row.observations.filter(item => item.build === target.digest).at(-1);
    return {
      ...row,
      acrossBuilds: rollup ? { status: rollup.rollupStatus, source: rollup.source, pointer: rollup.pointer } : { status: row.historical.status, source: row.historical.source, pointer: row.historical.pointer },
      targetBuild: current ? { status: current.coverage === 'full' ? 'passed' : 'partial', source: current.source, pointer: current.pointer } : { status: 'not_evaluated' },
    };
  });
  for (const natural of input.naturalEvents ?? []) {
    requireCondition(['observed', 'not_observed', 'deferred'].includes(natural.status) && natural.ids.every(id => rows.has(id)), `Invalid event ${natural.event}`);
    const source = await loadSource(natural.source, directory);
    if (natural.pointer !== null) requireCondition(pointerValue(source, natural.pointer) === (natural.status === 'observed'), `Event evidence disagrees for ${natural.event}`);
    else requireCondition(typeof source === 'string', `A JSON source needs a pointer for ${natural.event}`);
  }
  return {
    schemaVersion: 1, date: input.date, plan: planPath, manifest: evidencePath, targetBuild: target,
    summary: {
      total: scenarios.length,
      historical: countBy(scenarios, row => row.historical.status),
      acrossBuilds: countBy(scenarios, row => row.acrossBuilds.status),
      targetBuild: countBy(scenarios, row => row.targetBuild.status),
    },
    naturalEvents: input.naturalEvents, scenarios,
  };
}

const statusNames = { passed: 'пройден', partial: 'частично', blocked: 'заблокирован', failed: 'провален', deferred: 'отложен', not_evaluated: 'нет целевой проверки' };
const eventNames = { provider_429: 'Естественный 429', quota_reset: 'Естественный сброс подписки', kernel_pid_reuse: 'Повторное назначение PID ядром', independent_subscription: 'Второй физически независимый пул', sleep_and_reboot: 'Сон и перезагрузка отдельного Mac' };
const eventStatuses = { observed: 'наблюдалось', not_observed: 'не наблюдалось', deferred: 'отложено' };
const link = (source, text) => `[${text}](${source})`;
const oneLine = text => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ');

export function renderMarkdown(matrix) {
  const { summary, targetBuild } = matrix;
  const result = [
    `# Сводка 150 сценариев Herdr от ${matrix.date}`, '',
    `Сводка сгенерирована из [плана](2026-12-15-live-plan.md), исходных метрик и [реестра дополнений](../../../${matrix.manifest}). Обновить её можно командой \`node scripts/eval/herdr-matrix.mjs --write\`, проверить командой с \`--check\`.`, '',
    `Целевой столбец учитывает только отмеченные живые проверки сборки ${targetBuild.version} с SHA-256 \`${targetBuild.digest}\`. Совпадение номера версии само по себе не подтверждает совпадение сборки. У записей без целевого прогона остаётся прежняя оценка по разным сборкам.`, '',
    'Исторический столбец сохраняет последнюю запись первичных серий 15–16 декабря. Итог по разным сборкам учитывает последующие явно указанные наблюдения. Частичное наблюдение не переносит полный успех на другую сборку. Подстановка лимита, сигнал процесса и положительный ответ реальной подписки указаны отдельно от естественных событий.', '',
    '| Срез | Пройдено | Частично | Заблокировано | Отложено | Нет целевой проверки |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...[['Исторические серии', summary.historical], ['Оценка по разным сборкам', summary.acrossBuilds], ['Только целевая сборка', summary.targetBuild]].map(([label, counts]) => `| ${label} | ${counts.passed ?? 0} | ${counts.partial ?? 0} | ${counts.blocked ?? 0} | ${counts.deferred ?? 0} | ${counts.not_evaluated ?? 0} |`), '',
    '## Естественные события и стенд', '',
    '| Событие | Статус | Сценарии | Источник |',
    '| --- | --- | --- | --- |',
    ...matrix.naturalEvents.map(event => `| ${eventNames[event.event] ?? event.event} | ${eventStatuses[event.status]} | ${event.ids.join(', ')} | ${link(event.source, 'свидетельство')} |`), '',
    'В таблице не объединяются частичные проверки разных сборок в полный результат. Новую серию следует добавлять отдельным свидетельством с точным отпечатком и указанием границ.', '',
    '## Сценарии', '',
    `| ID | Приоритет | Историческая оценка | Оценка по разным сборкам | Целевая сборка ${targetBuild.version} |`,
    '| --- | --- | --- | --- | --- |',
  ];
  for (const row of matrix.scenarios) {
    const historic = link(row.historical.source, statusNames[row.historical.status]);
    const latest = link(row.acrossBuilds.source, statusNames[row.acrossBuilds.status]);
    const current = row.targetBuild.source ? link(row.targetBuild.source, statusNames[row.targetBuild.status]) : statusNames.not_evaluated;
    result.push(`| ${row.id} | ${row.priority} | ${historic} | ${latest} | ${current} |`);
  }
  result.push('', '## Дополнительные наблюдения', '');
  for (const row of matrix.scenarios.filter(row => row.observations.length)) {
    result.push(`### ${row.id}`, '');
    for (const item of row.observations) {
      result.push(`- ${item.date}, ${link(item.source, 'свидетельство')}. ${oneLine(item.note)} ${oneLine(item.limits)}`);
    }
    result.push('');
  }
  result.push('Исходные формулировки и указатели внутри JSON-файлов сохранены в [машиночитаемой сводке](2026-12-28-matrix.metrics.json).', '');
  return result.join('\n');
}

export async function matrixOutputs(options) {
  const matrix = await buildMatrix(options);
  return { matrix, json: JSON.stringify(matrix, null, 2) + '\n', markdown: renderMarkdown(matrix) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['--write', '--check'].includes(mode) || process.argv.length !== 3) {
    process.stderr.write('Usage: node scripts/eval/herdr-matrix.mjs --write|--check\n');
    process.exitCode = 2;
  } else {
    try {
      const { matrix, json, markdown } = await matrixOutputs();
      if (mode === '--write') {
        await writeFile(path.join(root, jsonOutput), json);
        await writeFile(path.join(root, markdownOutput), markdown);
      } else {
        requireCondition(await readFile(path.join(root, jsonOutput), 'utf8') === json, 'Matrix JSON is out of date');
        requireCondition(await readFile(path.join(root, markdownOutput), 'utf8') === markdown, 'Matrix Markdown is out of date');
      }
      process.stdout.write(JSON.stringify(matrix.summary) + '\n');
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
