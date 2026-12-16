import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The app directory at /. Not a PWA: each app installs on its own.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5172,
    strictPort: true,
    proxy: { '/api': 'http://localhost:8787', '/login': 'http://localhost:8787' },
  },
});
