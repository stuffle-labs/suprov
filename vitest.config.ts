import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'core',
          root: './packages/core',
          include: ['test/**/*.test.ts'],
          environment: 'node',
          env: { SUPROV_KEYCHAIN: 'off' },
          testTimeout: 15000,
        },
      },
      {
        resolve: { alias: { '@suprov/core': new URL('./packages/core/src/index.ts', import.meta.url).pathname } },
        test: {
          name: 'cli',
          root: './packages/cli',
          include: ['test/**/*.test.ts'],
          environment: 'node',
          env: { SUPROV_KEYCHAIN: 'off' },
          testTimeout: 15000,
        },
      },
      './packages/ui/vite.config.ts',
    ],
  },
});
