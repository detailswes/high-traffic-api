import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/__tests__/**', 'src/server.ts'],
    },
  },
  resolve: {
    // Allow .js extensions to resolve to .ts during tests (ESM compat)
    extensions: ['.ts', '.js'],
  },
});
