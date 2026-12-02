import { defineConfig } from 'vitest/config';

// Quote service tests live outside api/ so Vercel never deploys them as functions. App unit tests sit next to the code.
export default defineConfig({ test: { include: ['api-tests/**/*.test.ts', 'src/**/*.test.ts'], environment: 'node' } });
