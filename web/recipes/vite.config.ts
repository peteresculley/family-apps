import { appConfig } from '../shared/vite';

export default appConfig({
  base: '/r/',
  name: 'EatWell',
  description: 'Our family recipes',
  themeColor: '#c2410c',
  backgroundColor: '#0b1416',
  devPort: 5176,
  // Read offline: the recipes (one response with all of them) come from the network when there is one, else from
  // the last copy; pictures have random, never-reused names, so once fetched they're kept on the phone.
  runtimeCaching: [
    {
      urlPattern: ({ url }: { url: URL }) => url.pathname.startsWith('/api/recipes/images/'),
      handler: 'CacheFirst',
      options: {
        cacheName: 'recipe-images',
        expiration: { maxEntries: 3000, maxAgeSeconds: 60 * 60 * 24 * 365 },
        cacheableResponse: { statuses: [200] },
      },
    },
    {
      urlPattern: ({ url, request }: { url: URL; request: Request }) =>
        request.method === 'GET' && ['/api/recipes', '/api/me', '/api/users'].includes(url.pathname),
      handler: 'NetworkFirst',
      options: { cacheName: 'recipe-data', networkTimeoutSeconds: 6, cacheableResponse: { statuses: [200] } },
    },
  ],
});
