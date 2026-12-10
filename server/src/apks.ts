import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { requirePerson } from './auth.js';
import type { DB } from './db.js';

// The Android apps (mobile/, built on a laptop) are copied into <data>/apks/ as <app>.apk and downloaded from
// the home page. Phones install them by hand; after that the apps load the web apps from this server, so only
// changes to mobile/ need a new APK.

// Only apps that need something a browser can't do have an APK (see CLAUDE.md).
const APPS = ['sleep'] as const;

export function registerApkRoutes(app: FastifyInstance, db: DB, apkDir: string) {
  const auth = { preHandler: requirePerson(db) };
  const stat = (name: string) => {
    try {
      const s = fs.statSync(path.join(apkDir, `${name}.apk`));
      return s.isFile() ? s : null;
    } catch {
      return null;
    }
  };

  app.get('/api/apks', auth, async () => ({
    apks: APPS.flatMap((name) => {
      const s = stat(name);
      return s ? [{ app: name, size: s.size, updatedAt: Math.round(s.mtimeMs) }] : [];
    }),
  }));

  app.get<{ Params: { file: string } }>('/apk/:file', auth, async (req, reply) => {
    const name = APPS.find((a) => req.params.file === `${a}.apk`);
    const s = name && stat(name);
    if (!name || !s) return reply.callNotFound();
    return reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="family-${name}.apk"`)
      .header('content-length', s.size)
      .header('cache-control', 'no-cache')
      .send(fs.createReadStream(path.join(apkDir, `${name}.apk`)));
  });
}
