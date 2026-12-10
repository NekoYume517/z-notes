/**
 * Separate Vitest config for benchmarks.
 *
 * The normal suite (`vitest.config.ts`) only includes `src/**` so a plain
 * `pnpm test` never pays for large-document work. Run benchmarks with:
 *
 *   pnpm --filter @znotes/desktop exec vitest run --config vitest.bench.config.ts
 */
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [svelte()],
  test: {
    environment: 'jsdom',
    include: ['bench/**/*.bench.ts'],
    passWithNoTests: false,
    // Benchmarks print their own numbers; keep the run quiet otherwise.
    reporters: ['default'],
  },
});
