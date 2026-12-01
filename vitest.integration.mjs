import { defineConfig } from 'vitest/config';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The conformance-server lane: the same corpus, over real HTTP, against
 * `@ezclassify/conformance-server`. Split out of the default run because it
 * boots a server and binds a port.
 */
export default defineConfig({
    test: {
        root: __dirname,
        setupFiles: ['./tests/fail-on-console-error.ts'],
        include: ['tests/integration/**/*.spec.ts'],
        environment: 'node',
        globals: false,
        // The corpus records a describe-concept request whose query alone is
        // over 16 KiB, which the runtime reads and refuses with WORK_LIMIT.
        // Node's default header limit would answer it 431 before the replay
        // server saw it.
        execArgv: ['--max-http-header-size=65536'],
    },
});
