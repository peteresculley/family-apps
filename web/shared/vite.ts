import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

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
