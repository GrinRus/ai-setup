import { createAsyncCache } from './cache.mjs';

export function createUserDirectory(loadUser, { cache = createAsyncCache() } = {}) {
  return {
    async findName(id) { return (await cache.get(id, loadUser)).name; },
    invalidate(id) { return cache.invalidate(id); },
  };
}
