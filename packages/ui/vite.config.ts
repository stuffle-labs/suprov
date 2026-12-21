/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { brandGuard } from './scripts/brand-guard.mjs';

export default defineConfig({
  plugins: [react(), tailwindcss(), brandGuard()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, target: 'es2022' },
  server: {
    // `npm run dev` proxies the API to a running gateway (suprov start).
    proxy: { '/v1': 'http://127.0.0.1:8787', '/admin': 'http://127.0.0.1:8787', '/healthz': 'http://127.0.0.1:8787' },
  },
  test: {
    name: 'ui',
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['src/test/setup.ts'],
  },
});
