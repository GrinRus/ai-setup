# User directory cache

`src/cache.mjs` provides `createAsyncCache`; `src/users.mjs` consumes it through `createUserDirectory`. The current cache keeps successful values indefinitely. Run the existing compatibility checks with `npm test`.
