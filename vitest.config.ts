import { defineConfig } from 'vitest/config';

// Every test file gets its own database; TEST_DATABASE_URL points at a PostgreSQL 18 superuser.
export default defineConfig({ test: { pool: 'forks', isolate: true, testTimeout: 30_000, hookTimeout: 60_000, include: ['test/**/*.test.ts'] } });
