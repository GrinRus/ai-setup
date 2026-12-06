export function createAsyncCache(_options = {}) {
  const values = new Map();
  return {
    async get(key, loader) {
      if (values.has(key)) return values.get(key);
      const value = await loader(key);
      values.set(key, value);
      return value;
    },
    invalidate(key) { return values.delete(key); },
    clear() { values.clear(); },
  };
}
