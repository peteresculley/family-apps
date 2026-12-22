import { requirePerson } from './auth.js';
import { sendFile } from './files.js';
import { notFound, type App, type Services } from './http.js';

// The Android apps (mobile/, built on a laptop) are put in the bucket as apks/<app>.apk and downloaded from the home
// page. Phones install them by hand; after that the apps load the web apps from this site, so only changes to mobile/
// need a new APK.

// Only apps that need something a browser can't do have an APK (see CLAUDE.md).
const APPS = ['sleep', 'family'] as const;

export function registerApkRoutes(app: App, s: Services) {
  const auth = requirePerson(s);

  app.get('/api/apks', auth, async (c) => {
    const found = await Promise.all(APPS.map(async (name) => ({ name, file: await s.files.head(`apks/${name}.apk`) })));
    return c.json({ apks: found.flatMap(({ name, file }) => (file ? [{ app: name, size: file.size, updatedAt: file.uploaded.getTime() }] : [])) });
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
