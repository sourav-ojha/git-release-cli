import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integration tests spawn git, gh (fake) and node processes; 5s is too tight on loaded machines.
    testTimeout: 30_000,
  },
});
