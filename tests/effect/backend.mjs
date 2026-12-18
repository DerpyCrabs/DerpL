// The comparison owns the fixture and filter. Keep native sanitizer coverage by default.
export function testArgs(target, ...options) {
  return process.argv.includes('--miri')
    ? ['miri', '--test', target, ...options]
    : ['test', target, '--sanitize', ...options]
}
