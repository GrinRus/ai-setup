// Maintainer-only probe. No prompts, payloads, result bodies or task data in the counters.
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { effectPaths } from '../../src/effect-files.mjs';
import { installTransport } from './strategy-probe.ts';

export default function codingProbe(pi: any) {
  const sink = process.env.AI_EVAL_PROBE!;
  const limit = Number(process.env.AI_EVAL_MAX_REQUESTS);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Missing coding budget');
  installTransport(pi, limit);
  const dir = dirname(sink), root = join(dir, 'project');
  const files: string[] = JSON.parse(process.env.AI_EVAL_FILES!);
  const log = (type: string, data: object) => appendFileSync(sink, JSON.stringify({ type, at: Date.now(), ...data }) + '\n');
  const commands = ['node --test checks.mjs', 'git diff --check', 'git diff', 'git diff --stat', 'git status --short'];
  const control = process.env.AI_EVAL_ESCALATION === '1';
  let stage = control ? 'implement' : 'research', batch = false;
  pi.on('before_provider_request', (event: any, ctx: any) => {
    if (ctx.agent?.kind !== 'sub') return;
    const payload = event.payload;
    const tools = [...(payload.tools ?? [])];
    if (Array.isArray(payload.input)) for (const item of payload.input) {
      if (item?.type === 'additional_tools') tools.push(...item.tools);
    }
    const onlyRead = tools.length > 0 && tools.every(tool => (tool.name ?? tool.function?.name) === 'read');
    log('schema', { model: ctx.model?.id, declarations: tools.length, onlyRead });
  });
  pi.events.on('ai-setup:admission', ({ kind, refreshFailed }: any) => log('admission', { kind, refreshFailed: !!refreshFailed }));
  pi.on('tool_call', (event: any, ctx: any) => {
    const { toolName: tool, input } = event;
    const worker = ctx.agent?.kind === 'sub';
    let ok = false;
    try {
      if (tool === 'read') {
        const name = input.path.replace(/:(?:raw|\d+(?:-\d+)?)$/, '');
        ok = files.includes(relative(root, resolve(root, name)));
      } else if (!worker) {
        if (tool === 'task' && !batch && stage === 'research' && input.tasks?.length === 2) ok = batch = true;
        if (tool === 'flow_stage') ok = !control || ['implement', 'verify'].includes(input.stage);
        if (tool === 'flow_task') ok = ['list', 'finish'].includes(input.action);
        if (tool === 'bash') ok = stage !== 'research' && !input.async && !input.background && commands.includes(input.command.trim());
        if (['edit', 'write', 'apply_patch'].includes(tool) && (stage === 'implement' || control)) {
          const paths = effectPaths(root, tool, input);
          ok = paths.length > 0 && paths.every((name: string) => files.slice(0, control ? 1 : 3).includes(name));
        }
      }
    } catch { ok = false; }
    if (!ok) {
      log('denied', { tool, stage, worker });
      return { block: true, reason: 'Use only assigned files and the agreed tools and exact commands for this phase.' };
    }
  });
  pi.on('tool_result', (event: any, ctx: any) => {
    if (ctx.agent?.kind === 'sub' || event.isError || event.toolName !== 'flow_stage' || event.details?.status !== 'selected') return;
    stage = event.details.stage;
    log('stage', { stage });
    const target = join(dir, 'pre');
    if (stage === 'review' && !existsSync(target)) {
      mkdirSync(target);
      for (const name of files) copyFileSync(join(root, name), join(target, name));
    }
  });
}
