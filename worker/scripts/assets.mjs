// Gathers the built web apps into public/, each under its prefix, for the Worker's static assets. Run after the web builds.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = path.join(root, 'worker', 'public');
const APPS = { home: '', messages: 'c', todo: 't', sleep: 's', recipes: 'r', buttons: 'b', family: 'f', today: 'd' };

fs.rmSync(out, { recursive: true, force: true });
for (const [app, prefix] of Object.entries(APPS)) {
  const dist = path.join(root, 'web', app, 'dist');
  if (!fs.existsSync(path.join(dist, 'index.html'))) {
    console.error(`web/${app} isn't built. Run: npm run build`);
    process.exit(1);
  }
  fs.cpSync(dist, path.join(out, prefix), { recursive: true });
}

// Hashed assets never change; everything else (index.html, sw.js, manifest) is revalidated (Cloudflare's default).
const immutable = Object.values(APPS).map((p) => `${p && `/${p}`}/assets/*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable\n`);
fs.writeFileSync(
  path.join(out, '_headers'),
  `/*\n  Strict-Transport-Security: max-age=31536000\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  X-Robots-Tag: noindex\n${immutable.join('')}`,
);
console.log(`Web apps gathered in ${path.relative(root, out)}`);
