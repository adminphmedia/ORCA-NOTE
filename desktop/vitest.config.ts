import { defineConfig } from 'vitest/config';

// The tests talk to the real server from ../src, so they need the same PostgreSQL as the server tests.
export default defineConfig({ root: '..', test: { pool: 'forks', testTimeout: 60_000, hookTimeout: 60_000, include: ['desktop/test/**/*.test.ts'] } });
