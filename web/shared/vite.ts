import fs from 'node:fs';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * Every short text in the code of the app being built (the folder Vite runs in) and in web/shared, for track.ts: what is on a button may
 * only be recorded when it is wording of ours, never when it is somebody's (a chat, an item, a name). Of `Edit ${name}` that is "Edit".
 */
export function ownWords() {
  const words = new Set<string>();
  const add = (s: string) => {
    const w = s.replace(/&rsquo;/g, '’').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (w.length > 1 && w.length <= 60 && /\p{L}/u.test(w) && !/^[./@#]|[{}<>=;]|=>|\\/.test(w)) words.add(w);
  };
  const read = (dir: string) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory()) read(path.join(dir, f.name));
      else if (f.name.endsWith('.tsx')) {
        const code = fs.readFileSync(path.join(dir, f.name), 'utf8').replace(/^import .*$/gm, '').replace(/className=("[^"]*"|\{`[^`]*`\})/g, '');
        for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"([^"\n]*)"/g)) add((m[1] ?? m[2]).replace(/\\'/g, "'"));
        for (const m of code.matchAll(/`([^`]*)`/g)) m[1].split(/\$\{[^}]*\}/).forEach(add);
        for (const m of code.matchAll(/[>}]([^<>{}`]+)(?=[<{])/g)) add(m[1]);
      }
    }
  };
  read(path.resolve('src'));
  read(path.resolve('../shared'));
  return { __OWN_WORDS__: JSON.stringify([...words]) };
}

/**
 * Vite + PWA config shared by the apps. They differ in name, colours, dev port and `base`, the
 * path prefix the server serves them under (/c/, /t/, /s/). The prefix is also the PWA's scope,
 * so each app installs separately even though they share one hostname.
 */
export function appConfig(o: {
  base: string;
  name: string;
  description: string;
  themeColor: string;
  backgroundColor: string;
  devPort: number;
  /** Extra Workbox runtime caching rules. */
  runtimeCaching?: any[];
  /** Scripts in the app's public/ that its service worker also runs. */
  importScripts?: string[];
}) {
  return defineConfig({
    base: o.base,
    define: ownWords(),
    plugins: [
      react(),
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['favicon.svg'],
        manifest: {
          name: o.name,
          short_name: o.name,
          description: o.description,
          theme_color: o.themeColor,
          background_color: o.backgroundColor,
          display: 'standalone',
          id: o.base,
          start_url: o.base,
          scope: o.base,
          icons: [
            { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
            { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          ],
        },
        workbox: {
          navigateFallback: `${o.base}index.html`,
          runtimeCaching: o.runtimeCaching,
          importScripts: o.importScripts,
        },
      }),
    ],
    server: {
      port: o.devPort,
      strictPort: true,
      proxy: {
        // The server (npm run dev:server), which also has the list of apps at /.
        '/api': 'http://localhost:8787',
        '/login': 'http://localhost:8787',
        '^/(\\?.*)?$': 'http://localhost:8787',
        '^/assets/': 'http://localhost:8787',
        '/ws': { target: 'ws://localhost:8787', ws: true },
      },
    },
  });
}
