import { defineConfig } from 'vitest/config';

// Live-browser tests start real Chrome processes; running test files in parallel starves them
// (spurious 5 s timeouts). Run files one at a time with a generous per-test timeout.
export default defineConfig({
  test: { fileParallelism: false, testTimeout: 60_000, hookTimeout: 60_000 },
});
