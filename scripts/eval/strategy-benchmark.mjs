// Frozen before live comparison. Answers are evaluated only in final messages.
export const fixtures = [
  {
    id: 'inventory',
    files: {
      'inventory-config.mjs': `export const warehouses = {
  north: { code: 'N-14', replenishmentDays: 2 },
  south: { code: 'S-08', replenishmentDays: 4 },
  west: { code: 'W-21', replenishmentDays: 1 },
};
`,
      'stock.mjs': `export function stockStatus(count, reorderPoint) {
  if (!Number.isInteger(count) || count < 0) return 'invalid';
  if (count === 0) return 'empty';
  if (count <= reorderPoint) return 'reorder';
  return 'ready';
}
`,
    },
    workers: [
      {
        kind: 'lookup', file: 'inventory-config.mjs',
        prompt: 'Use the read tool to inspect inventory-config.mjs. Find the code of the south warehouse. Return one token in the form INV1=<code>, with no spaces.',
        answer: 'INV1=S-08',
      },
      {
        kind: 'analysis', file: 'stock.mjs',
        prompt: 'Use the read tool to inspect stock.mjs. Evaluate stockStatus for (-1,5), (0,5), (5,5), and (6,5), in that order. Return one token in the form INV2=<result>|<result>|<result>|<result>, with no spaces.',
        answer: 'INV2=invalid|empty|reorder|ready',
      },
    ],
  },
  {
    id: 'shipping',
    files: {
      'shipping-config.mjs': `export const carriers = [
  { service: 'standard', cutoffHour: 12 },
  { service: 'express', cutoffHour: 16 },
  { service: 'overnight', cutoffHour: 18 },
];
`,
      'shipping-charge.mjs': `export function shippingCharge(weightKg, member) {
  if (!Number.isFinite(weightKg) || weightKg <= 0) return 'invalid';
  if (weightKg > 10) return 'heavy';
  if (member || weightKg <= 2) return 'free';
  return 'fee';
}
`,
    },
    workers: [
      {
        kind: 'lookup', file: 'shipping-config.mjs',
        prompt: 'Use the read tool to inspect shipping-config.mjs. Find the cutoffHour of the express service. Return one token in the form SHP1=<hour>, with no spaces.',
        answer: 'SHP1=16',
      },
      {
        kind: 'analysis', file: 'shipping-charge.mjs',
        prompt: 'Use the read tool to inspect shipping-charge.mjs. Evaluate shippingCharge for (0,false), (2,false), (2.1,false), (12,true), and (4,true), in that order. Return one token in the form SHP2=<result>|<result>|<result>|<result>|<result>, with no spaces.',
        answer: 'SHP2=invalid|free|fee|heavy|free',
      },
    ],
  },
  {
    id: 'billing',
    files: {
      'billing-config.mjs': `export const invoiceRules = {
  standard: { rule: 'E3', retentionDays: 90 },
  overnight: { rule: 'X9', retentionDays: 30 },
  archival: { rule: 'A2', retentionDays: 365 },
};
`,
      'credits.mjs': `export function payableCents(cents, credits) {
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(credits) || cents < 0 || credits < 0) return 'invalid';
  return Math.max(0, cents - credits);
}
`,
    },
    workers: [
      {
        kind: 'lookup', file: 'billing-config.mjs',
        prompt: 'Use the read tool to inspect billing-config.mjs. Find the rule of the overnight invoice. Return one token in the form BIL1=<rule>, with no spaces.',
        answer: 'BIL1=X9',
      },
      {
        kind: 'analysis', file: 'credits.mjs',
        prompt: 'Use the read tool to inspect credits.mjs. Evaluate payableCents for (0,0), (100,30), (100,100), (99,120), and (-1,0), in that order. Return one token in the form BIL2=<result>|<result>|<result>|<result>|<result>, with no spaces.',
        answer: 'BIL2=0|70|0|0|invalid',
      },
    ],
  },
];

// A three-by-three Latin square gives each strategy each position once.
export const plan = [
  { id: 'inventory', strategy: 'baseline' },
  { id: 'inventory', strategy: 'economy' },
  { id: 'inventory', strategy: 'balanced' },
  { id: 'shipping', strategy: 'economy' },
  { id: 'shipping', strategy: 'balanced' },
  { id: 'shipping', strategy: 'baseline' },
  { id: 'billing', strategy: 'balanced' },
  { id: 'billing', strategy: 'baseline' },
  { id: 'billing', strategy: 'economy' },
];

// Markers may be surrounded by prose or markdown, but a longer identifier,
// value, or list cannot satisfy the expected answer by matching its substring.
function hasMarker(text, marker) {
  if (typeof text !== 'string' || typeof marker !== 'string' || !marker.includes('=')) return false;
  const label = marker.slice(0, marker.indexOf('='));
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![A-Za-z0-9_=|.\\-])(${escaped}=[A-Za-z0-9_|\\-]+(?:\\.[A-Za-z0-9_|\\-]+)*)(?![A-Za-z0-9_=|\\-]|\\.[A-Za-z0-9_|\\-])`, 'gu');
  const matches = [...text.matchAll(pattern)].map(match => match[1]);
  // Repeated consistent answers are allowed. A conflicting value in the same
  // final message makes the response ambiguous and fails the whole marker.
  return matches.length > 0 && matches.every(match => match === marker);
}

// Only the two child final messages and the coordinator final message belong
// here. Inputs, prompts, tool traces and intermediate messages are excluded.
export function grade(fixture, workerTexts, coordinatorText) {
  const expected = fixture?.workers?.map(worker => worker.answer);
  if (!Array.isArray(expected) || expected.length !== 2 || !Array.isArray(workerTexts) || workerTexts.length !== 2) {
    return { workers: [false, false], coordinator: false, passed: false };
  }
  const workers = expected.map((answer, index) => hasMarker(workerTexts[index], answer));
  const coordinator = expected.every(answer => hasMarker(coordinatorText, answer));
  return { workers, coordinator, passed: workers.every(Boolean) && coordinator };
}
