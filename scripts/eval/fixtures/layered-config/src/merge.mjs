export function mergeConfig(base, overlay) {
  if (base && overlay && typeof base === 'object' && typeof overlay === 'object' && !Array.isArray(base) && !Array.isArray(overlay)) {
    return { ...base, ...overlay };
  }
  return overlay;
}
