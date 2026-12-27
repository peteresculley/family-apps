import { appConfig } from '../shared/vite';

export default appConfig({
  base: '/c/',
  name: process.env.APP_NAME ?? 'Messages',
  description: 'Private chat for the family',
  themeColor: '#0f766e',
  backgroundColor: '#0b1416',
  devPort: 5173,
  importScripts: ['push-sw.js'],
  runtimeCaching: [
    {
      // Attachments are immutable (random ids), so cache them on-device once fetched.
      urlPattern: ({ url }: { url: URL }) => url.pathname.startsWith('/api/uploads/'),
      handler: 'CacheFirst',
      options: {
        cacheName: 'attachments',
        expiration: { maxEntries: 500, maxAgeSeconds: 60 * 60 * 24 * 60 },
        cacheableResponse: { statuses: [200] },
      },
    },
  ],
});
