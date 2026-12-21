// Compute the bytes that a simple apply_patch section would produce. This is
// deliberately stricter than OMP's patch matcher: offsets must be unique and
// context matching must be exact.
const wellFormed = value => typeof value === 'string' &&
  !/[\r\n\0\uFEFF]/u.test(value) && Buffer.from(value).toString('utf8') === value;

export function applyPatchText(kind, rows, text) {
  if (!Array.isArray(rows) || !rows.every(wellFormed)) return;
  if (kind === 'Add') {
    if (text !== undefined || !rows.length || rows.some(row => !row.startsWith('+'))) return;
    // OMP can strip an extra leading plus when every nonempty added row
    // itself starts with a plus. Do not infer that normalization.
    if (rows.some(row => row.startsWith('++'))) return;
    return rows.map(row => row.slice(1)).join('\n') + '\n';
  }
  if (kind !== 'Update' || typeof text !== 'string' || /[\r\0\uFEFF]/u.test(text) ||
      Buffer.from(text).toString('utf8') !== text) return;

  const body = rows[0] === '@@' ? rows.slice(1) : rows;
  if (!body.length || body.some(row => ![' ', '-', '+'].includes(row[0]))) return;
  const before = body.filter(row => row[0] !== '+').map(row => row.slice(1));
  const after = body.filter(row => row[0] !== '-').map(row => row.slice(1));
  if (!before.length || !body.some(row => row[0] === '+' || row[0] === '-')) return;
  // The native patch engine can treat blank or whitespace-only old rows as
  // equivalent and choose a different match. Do not predict those forms.
  if (before.some(row => !row.trim())) return;

  const finalNewline = text.endsWith('\n');
  const lines = text ? (finalNewline ? text.slice(0, -1) : text).split('\n') : [];
  if (!lines.length) return;
  // Sentinel newlines make matches line-aligned, including blank lines and
  // matches at either file boundary. Searching the joined string also avoids
  // quadratic scans for large repeated blocks.
  const source = '\n' + lines.join('\n') + '\n';
  const search = '\n' + before.join('\n') + '\n';
  const position = source.indexOf(search);
  if (position < 0 || source.indexOf(search, position + 1) >= 0) return;
  const index = source.slice(0, position).split('\n').length - 1;
  const next = lines.slice(0, index).concat(after, lines.slice(index + before.length));
  // With no final newline, the native engine collapses some newly exposed
  // terminal empty rows. Leave that form for manual reconciliation.
  if (!finalNewline && next.at(-1) === '') return;
  const result = next.join('\n') + (next.length && finalNewline ? '\n' : '');
  // Identical bytes cannot establish whether the attempted write happened.
  if (result === text) return;
  return result;
}
