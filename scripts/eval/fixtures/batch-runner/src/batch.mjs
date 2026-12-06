export async function runBatch(items, work, { concurrency = 2, signal } = {}) {
  let cursor = 0;
  const results = [];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results.push(await work(items[index], index, signal));
    }
  }));
  return results;
}
