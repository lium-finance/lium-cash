import { defineConfig } from 'vitest/config';

// Quote service tests live outside api/ so Vercel never deploys them as functions.
export default defineConfig({ test: { include: ['api-tests/**/*.test.ts'], environment: 'node' } });
