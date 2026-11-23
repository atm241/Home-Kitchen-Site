/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// In development the app is served on :3000 and the API runs on :5001. The
// dev server forwards /api and /uploads to it, so the browser only ever talks
// to one origin, exactly as in production behind nginx (nginx.conf).
const API = process.env.API_PROXY_TARGET || 'http://localhost:5001';

export default defineConfig({
  plugins: [
    react(),
    // Builds src/service-worker.ts into /service-worker.js, with the list of
    // files to precache filled in. The worker is registered by
    // serviceWorkerRegistration.ts and the web manifest is public/manifest.json.
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'service-worker.ts',
      injectRegister: false,
      manifest: false,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,ico}'],
      },
    }),
  ],
  server: {
    port: 3000,
    proxy: { '/api': API, '/uploads': API },
  },
  preview: { port: 3000 },
  build: {
    outDir: 'build',
    // Hashed bundles go under /static/, which nginx caches as immutable.
    assetsDir: 'static',
    // No source maps: they'd publish the app's source to anyone.
    sourcemap: false,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/setupTests.ts',
  },
});
