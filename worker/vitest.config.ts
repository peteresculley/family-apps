import fs from 'node:fs';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The assets folder must exist for the Worker to start; its content doesn't matter here.
fs.mkdirSync(new URL('./public', import.meta.url), { recursive: true });

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: { bindings: { ACCESS_TEAM: 'test-team', ACCESS_AUD: 'test-aud', ADMIN_TOKEN: 'test-admin', TZ: 'Europe/Berlin', DEV_AUTH_EMAIL: '' } },
          }),
        ],
        test: { name: 'worker', include: ['test/*.test.ts'], exclude: ['test/*.node.test.ts'], setupFiles: ['test/setup.ts'] },
      },
      // Needs programs on this computer (the Buttons helper), so it runs in Node against a local copy of the Worker.
      { test: { name: 'node', include: ['test/*.node.test.ts'], testTimeout: 60_000, hookTimeout: 60_000 } },
    ],
  },
});
