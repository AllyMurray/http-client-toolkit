export function rateLimitCount(resources: unknown): number {
  return Array.isArray(resources)
    ? resources.length
    : typeof resources === 'number'
      ? resources
      : 0;
}
