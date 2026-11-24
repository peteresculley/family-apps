import { defineConfig } from 'vitest/config';

// Some dependencies (e.g. content-disposition, via @fastify/static) are ESM-only and get require()d,
// which needs Node >= 22.12. On older Node the suite fails with a confusing "require() of ES Module" error.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  throw new Error(`Node ${process.versions.node} is too old; tests need Node >= 22.12. Run \`nvm use\` first.`);
}

export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });
