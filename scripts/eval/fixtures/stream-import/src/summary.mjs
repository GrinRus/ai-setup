import { readRecords } from './reader.mjs';

export async function summarizeEvents(source, options = {}) {
  const users = new Map();
  let count = 0, total = 0;
  for await (const { value } of readRecords(source, options)) {
    count++;
    total += value.amount;
    const row = users.get(value.user) ?? { user: value.user, count: 0, total: 0 };
    row.count++;
    row.total += value.amount;
    users.set(value.user, row);
  }
  return { count, total, users: [...users.values()] };
}
