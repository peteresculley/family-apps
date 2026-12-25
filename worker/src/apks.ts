import { requirePerson } from './auth.js';
import { sendFile } from './files.js';
import { notFound, type App, type Services } from './http.js';

// The Android apps (mobile/, built on a laptop) are put in the bucket as apks/<app>.apk and downloaded from the home
// page, with their version in apks/<app>.json. Phones install them by hand once; after that the apps load the web apps
// from this site, and update themselves when the version here is newer (Updater.java).

// Only apps that need something a browser can't do have an APK (see CLAUDE.md).
const APPS = ['sleep', 'family', 'today'] as const;

/** The APK's Android version code; 0 when not known (then no phone updates to it). */
async function version(s: Services, name: string): Promise<number> {
  const file = await s.files.get(`apks/${name}.json`);
  const info = await file?.json<{ version?: unknown }>().catch(() => null);
  return typeof info?.version === 'number' ? info.version : 0;
}

export function registerApkRoutes(app: App, s: Services) {
  const auth = requirePerson(s);

  app.get('/api/apks', auth, async (c) => {
    const found = await Promise.all(
      APPS.map(async (name) => ({ name, file: await s.files.head(`apks/${name}.apk`), version: await version(s, name) })),
    );
    return c.json({
      apks: found.flatMap(({ name, file, version }) => (file ? [{ app: name, size: file.size, updatedAt: file.uploaded.getTime(), version }] : [])),
    });
  });

  app.get('/apk/:file', auth, async (c) => {
    const name = APPS.find((a) => c.req.param('file') === `${a}.apk`);
    if (!name) return notFound(c);
    return sendFile(c, s.files, `apks/${name}.apk`, {
      'content-type': 'application/vnd.android.package-archive',
      'content-disposition': `attachment; filename="family-${name}.apk"`,
      'cache-control': 'no-cache',
    });
  });
}
