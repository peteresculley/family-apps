import crypto from 'node:crypto';
import fs from 'node:fs';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// The assets folder must exist for the Worker to start; its content doesn't matter here.
fs.mkdirSync(new URL('./public', import.meta.url), { recursive: true });

// A made-up Firebase service account, so the pushes (src/fcm.ts) are signed for real; test/location.test.ts plays Google.
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const FCM_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'family-test', client_email: 'push@family-test.iam.gserviceaccount.com', private_key: privateKey });

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            remoteBindings: false, // or the AI binding signs in to Cloudflare
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: { bindings: { ACCESS_TEAM: 'test-team', ACCESS_AUD: 'test-aud', ADMIN_TOKEN: 'test-admin', TZ: 'Europe/Berlin', DEV_AUTH_EMAIL: '', FCM_SERVICE_ACCOUNT } },
          }),
        ],
        test: { name: 'worker', include: ['test/*.test.ts'], exclude: ['test/*.node.test.ts'], setupFiles: ['test/setup.ts'] },
      },
      // Needs programs on this computer (the Buttons helper), so it runs in Node against a local copy of the Worker.
      { test: { name: 'node', include: ['test/*.node.test.ts'], testTimeout: 60_000, hookTimeout: 60_000 } },
    ],
  },
});
