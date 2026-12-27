import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { applyPatchText } from './apply-patch-text.mjs';

// Recognize only paths whose interpretation is shared by the pinned OMP file
// tools and this journal. Unknown wire formats must be reconciled separately.
function localPath(root, supplied) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('Project root must be absolute');
  if (typeof supplied !== 'string' || !supplied || supplied.trim() !== supplied || /[^\S ]|[\x00-\x1f\x7f\\:'"]/u.test(supplied)) {
    throw new Error('Unsupported or ambiguous file path');
  }
  if (/^(?:~|@)/u.test(supplied) || supplied.includes('[') || supplied.includes(']')) {
    throw new Error('Unsupported or ambiguous file path');
  }
  const components = supplied.split('/');
  if (components.some((part, index) => part === '..' || (part === '.' && index !== 0))) {
    throw new Error('Path contains an ambiguous traversal');
  }
  const base = path.resolve(root);
  const target = path.resolve(base, supplied);
  const relative = path.relative(base, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('File path is outside the project');
  }
  return relative.split(path.sep).join('/');
}

// OMP write accepts a complete read-tool header as its path argument.
function unwrapPath(supplied) {
  if (typeof supplied !== 'string') throw new Error('Missing file path');
  if (!supplied.startsWith('[') && !supplied.endsWith(']')) return supplied;
  const match = /^\[([^\[\]]+)\]$/u.exec(supplied);
  if (!match) throw new Error('Invalid hashline path');
  const inner = match[1];
  const tagged = /^(.*)#[0-9a-f]{4}$/iu.exec(inner);
  if (tagged) return tagged[1];
  if (inner.includes('#')) throw new Error('Ambiguous hashline path');
  return inner;
}

// OMP's native hashline parser removes ASCII spaces and tabs around the
// filename inside [path#tag]. Restrict normalization to that verified form.
// In apply_patch, a leading space can be part of the actual filename even
// when OMP's inspector reports a trimmed path, so it must never use this.
const hashlinePath = supplied => supplied.replace(/^[ \t]+|[ \t]+$/gu, '');

function patchPaths(root, text, expectApplyPatch, headers, sections) {
  if (typeof text !== 'string') throw new Error('Missing patch text');
  const lines = text.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
  while (lines.at(-1) === '') lines.pop();
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch') {
    throw new Error('Unsupported patch framing');
  }
  const paths = [];
  let mode;
  let section;
  let moved = false;
  for (const line of lines) {
    const apply = /^\*\*\* (Add|Update|Delete) File: (.+)$/u.exec(line);
    const hashline = /^\[(.+)#[0-9a-f]{4}\]$/iu.exec(line);
    if (apply || hashline) {
      const next = apply ? 'apply' : 'hashline';
      if (mode && mode !== next || expectApplyPatch && next !== 'apply') throw new Error('Ambiguous patch format');
      mode = next;
      section = apply?.[1] ?? 'hashline';
      moved = false;
      const target = localPath(root, apply ? apply[2] : hashlinePath(hashline[1]));
      if (hashline) headers.push(target);
      sections?.push({ path: target, kind: section, rows: [] });
      paths.push(target);
      continue;
    }
    if (!section) throw new Error('Patch section is missing');
    sections?.at(-1).rows.push(line);
    if (mode === 'apply') {
      const move = /^\*\*\* Move to: (.+)$/u.exec(line);
      if (move) {
        if (section !== 'Update' || moved) throw new Error('Ambiguous patch move');
        paths.push(localPath(root, move[1]));
        moved = true;
      } else if (line === '' || line === '*** End of File' || /^@@/u.test(line) || /^[ +\-]/u.test(line)) {
        // Hunk and payload lines do not introduce filesystem targets.
      } else throw new Error('Unsupported patch line');
    } else {
      const move = /^MV (.+)$/u.exec(line);
      if (move) {
        if (moved) throw new Error('Ambiguous hashline move');
        paths.push(localPath(root, move[1]));
        moved = true;
      } else if (line === '' || line === 'REM' || /^\+/u.test(line) || /^(?:PUT|CUT)\s+.+$/u.test(line)) {
        // Hashline body rows and line operations do not name another file.
      } else throw new Error('Unsupported hashline line');
    }
  }
  if (!paths.length) throw new Error('Patch contains no file targets');
  return paths;
}

function inspectTargets(root, toolName, input, sections) {
  if (!['write', 'edit', 'apply_patch'].includes(toolName)) throw new Error('Unsupported file tool');
  const args = typeof input === 'string' && toolName !== 'write' ? { input } : input;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid tool arguments');
  let targets;
  if (toolName === 'write') {
    if (Object.keys(args).some(key => !['path', 'content'].includes(key))
      || typeof args.content !== 'string' || typeof args.path !== 'string') throw new Error('Invalid write arguments');
    targets = [localPath(root, unwrapPath(args.path))];
  } else if (typeof args.input === 'string' || typeof args._input === 'string') {
    const key = typeof args.input === 'string' ? 'input' : '_input';
    const metadata = toolName === 'edit' && Array.isArray(args.paths);
    if (Object.keys(args).some(name => name !== key && !(metadata && ['path', 'paths'].includes(name)))) {
      throw new Error('Ambiguous edit arguments');
    }
    const headers = [];
    targets = patchPaths(root, args[key], toolName === 'apply_patch', headers, sections);
    // OMP normalizes the event with the source headers only. Derive the
    // complete effect set (including rename destinations) from the patch.
    if (metadata && (!headers.length || headers.length !== args.paths.length ||
        headers.some((path, i) => path !== localPath(root, args.paths[i])) ||
        args.path !== undefined && (headers.length !== 1 || localPath(root, args.path) !== headers[0]))) {
      throw new Error('Edit event paths disagree with patch headers');
    }
  } else if (toolName === 'edit' && typeof args.path === 'string') {
    // The pinned edit inspector keeps structured paths verbatim. Unlike
    // write's path, a bracketed edit path is not unambiguously unwrapped.
    targets = [localPath(root, args.path)];
    if (Array.isArray(args.edits) && args.edits.length && args.old_string === undefined && args.new_string === undefined) {
      if (Object.keys(args).some(key => !['path', 'edits'].includes(key))) throw new Error('Ambiguous patch arguments');
      for (const edit of args.edits) {
        if (!edit || typeof edit !== 'object' || Array.isArray(edit)
          || Object.keys(edit).some(key => !['op', 'rename', 'diff'].includes(key))
          || edit.op !== undefined && !['create', 'delete', 'update'].includes(edit.op)
          || edit.diff !== undefined && typeof edit.diff !== 'string'
          || edit.rename !== undefined && typeof edit.rename !== 'string') throw new Error('Invalid patch edit');
        if (edit.rename !== undefined) targets.push(localPath(root, edit.rename));
      }
    } else if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string' || args.edits !== undefined
      || args.replace_all !== undefined && typeof args.replace_all !== 'boolean'
      || Object.keys(args).some(key => !['path', 'old_string', 'new_string', 'replace_all'].includes(key))) {
      throw new Error('Unsupported edit arguments');
    }
  } else throw new Error('Unsupported edit arguments');
  return [...new Set(targets)].sort();
}

/** Return all project-relative file targets of supported native OMP calls. */
export function effectPaths(root, toolName, input) {
  return inspectTargets(root, toolName, input);
}

const identity = stat => [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
const same = (left, right) => identity(left) === identity(right);

async function checkedStat(file) {
  try { return await lstat(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

const maxEditBytes = 1024 * 1024;

// Derive edit predictions from the same descriptor and bytes as the stamp.
// Large files still get the usual streaming digest and normal tool receipts.
async function observeFile(root, relative, capture = false) {
  if (typeof relative !== 'string' || path.isAbsolute(relative)) throw new Error('Expected a project-relative file path');
  const normalized = localPath(root, relative);
  if (relative !== normalized) throw new Error('Expected a normalized project-relative file path');
  const base = path.resolve(root);
  if (await realpath(base) !== base) throw new Error('Project root must be canonical');
  const segments = normalized.split('/');
  const ancestors = [];
  let current = base;
  const rootStat = await checkedStat(base);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Invalid project root');
  ancestors.push([base, rootStat]);
  let observed;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    observed = await checkedStat(current);
    if (!observed) break;
    if (observed.isSymbolicLink()) throw new Error('Symbolic links cannot be journaled');
    if (i < segments.length - 1) {
      if (!observed.isDirectory()) throw new Error('A file parent is not a directory');
      ancestors.push([current, observed]);
    }
  }
  const verifyAncestors = async () => {
    for (const [directory, before] of ancestors) {
      const after = await checkedStat(directory);
      if (!after || !after.isDirectory() || after.isSymbolicLink() || !same(before, after)) {
        throw new Error('A parent directory changed during observation');
      }
    }
  };
  if (!observed) {
    await verifyAncestors();
    if (await checkedStat(current)) throw new Error('A file appeared during observation');
    return { stamp: 'missing' };
  }
  if (!observed.isFile() || observed.nlink !== 1n) throw new Error('Only regular, singly linked files can be journaled');
  if (typeof constants.O_NOFOLLOW !== 'number') throw new Error('Platform cannot safely inspect files without following links');
  const descriptor = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await descriptor.stat({ bigint: true });
    if (!before.isFile() || !same(before, observed)) throw new Error('File changed before observation');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const bytes = capture && before.size <= maxEditBytes ? Buffer.alloc(Number(before.size)) : undefined;
    let total = 0n;
    while (true) {
      const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      total += BigInt(bytesRead);
      if (total > before.size) throw new Error('File grew during observation');
      hash.update(buffer.subarray(0, bytesRead));
      bytes?.set(buffer.subarray(0, bytesRead), Number(total) - bytesRead);
    }
    const after = await descriptor.stat({ bigint: true });
    const named = await checkedStat(current);
    if (total !== before.size || !same(before, after) || !named || !same(before, named)) {
      throw new Error('File changed during observation');
    }
    await verifyAncestors();
    return { stamp: `file:${identity(before)}:sha256:${hash.digest('hex')}`, bytes };
  } finally { await descriptor.close(); }
}

/** A stamp observes changes, including same-byte rewrites. It is not a lock. */
export async function fileStamp(root, relative) {
  return (await observeFile(root, relative)).stamp;
}

// Predict only unambiguous replacements on ordinary UTF-8 files. Never ask
// the model to infer whether a patch succeeded, or execute a patch on restart.
function editedText(input, { bytes, stamp }, section) {
  if (section?.kind === 'Add' && stamp === 'missing') return applyPatchText('Add', section.rows);
  if (!bytes) return;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || /[\r\0\uFEFF]/u.test(text)) return;
  if (typeof input.old_string === 'string') {
    const old = input.old_string;
    const offset = text.indexOf(old);
    if (!old || offset < 0 || text.lastIndexOf(old) !== offset) return;
    return text.slice(0, offset) + input.new_string + text.slice(offset + old.length);
  }
  // The pinned OMP hashline format uses 1-based inclusive positions in
  // the pre-edit snapshot. No block selectors, registers or fuzzy matching.
  if (section?.kind === 'Update') return applyPatchText('Update', section.rows, text);
  if (section?.kind !== 'hashline' || section.rows.length < 2) return;
  const [instruction, ...body] = section.rows;
  const range = /^PUT ([1-9]\d*)\.=([1-9]\d*):$/u.exec(instruction);
  const gap = /^PUT ([<>])([1-9]\d*|\$):$/u.exec(instruction);
  if (!range && !gap) return;
  if (!body.every(line => line.startsWith('+'))) return;
  const newline = text.endsWith('\n') ? '\n' : '';
  const lines = text ? (newline ? text.slice(0, -1) : text).split('\n') : [];
  let start, end;
  if (range) {
    start = Number(range[1]) - 1;
    end = Number(range[2]);
    if (end <= start || end > lines.length) return;
  } else {
    if (gap[2] === '$' && gap[1] !== '>') return;
    const at = gap[2] === '$' ? lines.length : Number(gap[2]);
    if (at > lines.length) return;
    start = end = gap[1] === '>' ? at : at - 1;
  }
  return lines.slice(0, start).concat(body.map(line => line.slice(1)), lines.slice(end)).join('\n') + newline;
}

/** Called before dispatch. The journal stores a digest, never the projected bytes. */
export async function effectIntent(root, tool, input) {
  const sections = [];
  const paths = inspectTargets(root, tool, input, sections);
  const patch = typeof input === 'string' ? input : input.input ?? input._input;
  const byPath = new Map(sections.map(section => [section.path, section]));
  // Every section must describe exactly one distinct target. Never reduce
  // a patch to its predictable subset if another section is ambiguous.
  const simple = paths.length <= 128 && sections.length === paths.length && byPath.size === paths.length &&
    new Set(paths.map(name => name.normalize('NFC').toLowerCase())).size === paths.length &&
    typeof patch === 'string' && patch.length <= maxEditBytes && !/[\r\0]/u.test(patch);
  const capture = simple || (tool === 'edit' && typeof input.old_string === 'string');
  const files = [], expectedFiles = [];
  // Bound memory to one source file at a time even for a large batch.
  for (const file of paths) {
    const observed = await observeFile(root, file, capture);
    files.push([file, observed.stamp]);
    const content = tool === 'write' ? input.content : capture ? editedText(input, observed, byPath.get(file)) : undefined;
    if (content === undefined) continue;
    const expected = 'sha256:' + createHash('sha256').update(content).digest('hex');
    if (!observed.stamp.endsWith(':' + expected)) expectedFiles.push([file, expected]);
  }
  if (expectedFiles.length !== paths.length) return { files };
  return paths.length === 1 ? { files, expected: expectedFiles[0][1] } : { files, expectedFiles };
}
