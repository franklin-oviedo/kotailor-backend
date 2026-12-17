import { defineConfig } from 'vitest/config';

export default defineConfig({
  envDir: false,
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    include: ['worker/**/*.test.ts'],
  },
});
