import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    exclude: [...configDefaults.exclude, '**/.tmp/**'],
    // The e2e app boots through ConfigModule.forRoot() (fail-fast validated),
    // so a minimal valid environment is required for tests.
    env: {
      BASE_CURRENCY: 'SYP',
      SECONDARY_CURRENCY: 'USD',
      FACTORY_TIMEZONE: 'Asia/Damascus',
    },
  },
});
