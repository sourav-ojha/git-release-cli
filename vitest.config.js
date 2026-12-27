import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integration tests spawn git, gh (fake) and node processes; 5s is too tight on loaded machines.
    testTimeout: 30_000,
    // The developer's own Git settings (signing, hooks, columns) must not affect the tests.
    env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  },
});
