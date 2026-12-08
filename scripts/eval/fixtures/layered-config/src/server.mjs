import { loadConfig } from './config.mjs';

export async function resolveServerOptions(file) {
  const config = await loadConfig(file);
  return { host: config.server?.host ?? '127.0.0.1', port: config.server?.port ?? 3000 };
}
