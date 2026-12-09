/**
 * End-to-end tests for security fix selection in `npm run deps:relock`.
 *
 * Each test copies the repository's own `deps:relock`, `check:*` scripts and
 * the scripts they call into a throwaway project, then runs the real npm
 * against a local server standing in for both the npm registry and OSV. The
 * lockfile npm writes is the evidence.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 86_400_000;
const OLD = 30;
const YOUNG = 2;

interface Published {
    /** Age in days. */
    age: number;
    dependencies?: Record<string, string>;
}

/** Registry stand-in: package name to version to its publication. */
let packages: Record<string, Record<string, Published>> = {};
/** OSV stand-in: `name@version` to the advisory records that affect it. */
let advisories: Record<string, Array<Record<string, unknown>>> = {};
let advisoryDown = false;
/** When set, the OSV stand-in accepts requests and never answers. */
let advisoryStalled = false;
let advisoryRequests: string[] = [];
/** The moment publication ages count back from, fixed per test. */
let now = Date.now();

let server: Server;
let origin: string;

function packument(name: string) {
    const versions: Record<string, unknown> = {};
    const time: Record<string, string> = {};
    for (const [version, published] of Object.entries(packages[name] ?? {})) {
        versions[version] = {
            name,
            version,
            dependencies: published.dependencies ?? {},
            dist: {
                tarball: `${origin}/${name}/-/${name}-${version}.tgz`,
                integrity: `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`,
            },
        };
        time[version] = new Date(now - published.age * DAY_MS).toISOString();
    }
    const latest = Object.keys(versions).at(-1) ?? '0.0.0';
    return { name, 'dist-tags': { latest }, versions, time };
}

function readBody(request: import('node:http').IncomingMessage) {
    return new Promise<string>((done) => {
        let text = '';
        request.on('data', (chunk) => (text += chunk));
        request.on('end', () => done(text));
    });
}

beforeAll(async () => {
    server = createServer(async (request, response) => {
        const url = request.url ?? '/';
        const json = (status: number, body: unknown) =>
            response
                .writeHead(status, { 'content-type': 'application/json' })
                .end(JSON.stringify(body));
        if (url.startsWith('/v1/')) {
            advisoryRequests.push(url);
            if (advisoryDown) return json(500, {});
            if (advisoryStalled) return;
            const body =
                request.method === 'POST' ? await readBody(request) : '';
            const lookup = (query: {
                version: string;
                package: { name: string };
            }) => advisories[`${query.package.name}@${query.version}`] ?? [];
            if (url === '/v1/querybatch') {
                const { queries } = JSON.parse(body) as {
                    queries: Array<{
                        version: string;
                        package: { name: string };
                    }>;
                };
                return json(200, {
                    results: queries.map((query) => ({
                        vulns: lookup(query).map(({ id }) => ({ id })),
                    })),
                });
            }
            if (url === '/v1/query') {
                return json(200, { vulns: lookup(JSON.parse(body)) });
            }
            return json(404, {});
        }
        const name = decodeURIComponent(url.slice(1));
        if (packages[name] === undefined) return json(404, {});
        return json(200, packument(name));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (address === null || typeof address === 'string') {
        throw new Error('stand-in server did not bind a port');
    }
    // The server listens on loopback only. 0.0.0.0 reaches it as a client
    // address and is not a spelling the portability check refuses as
    // machine-local, so the real check runs unchanged on the stand-in's URLs.
    origin = `http://0.0.0.0:${address.port}`;
});

afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((done, fail) =>
        server.close((error) => (error ? fail(error) : done())),
    );
});

beforeEach(() => {
    packages = {};
    advisories = {};
    advisoryDown = false;
    advisoryStalled = false;
    advisoryRequests = [];
    now = Date.now();
});

const fixedIn = (name: string, id: string, fixed: string) => ({
    id,
    affected: [
        {
            package: { name, ecosystem: 'npm' },
            ranges: [
                {
                    type: 'SEMVER',
                    events: [{ introduced: '0' }, { fixed }],
                },
            ],
        },
    ],
});

/**
 * A throwaway project whose `deps:relock` and `check:*` scripts, and the files
 * they call, are this repository's own.
 */
function project(dependencies: Record<string, string>): string {
    const dir = mkdtempSync(resolve(tmpdir(), 'ezclassify-security-fix-'));
    const own = JSON.parse(
        readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    const scripts = Object.fromEntries(
        ['deps:relock', 'check:lockfile-portable', 'check:dependency-age'].map(
            (name) => [name, own.scripts[name]],
        ),
    );
    writeFileSync(
        resolve(dir, 'package.json'),
        JSON.stringify(
            { name: 'fixture', version: '1.0.0', scripts, dependencies },
            null,
            4,
        ) + '\n',
    );
    copyFileSync(resolve(repositoryRoot, '.npmrc'), resolve(dir, '.npmrc'));
    mkdirSync(resolve(dir, 'scripts'));
    for (const file of [
        'relock.mjs',
        'select-security-fixes.mjs',
        'check-dependency-age.mjs',
        'semver.mjs',
        'check-lockfile-portable.mjs',
    ]) {
        copyFileSync(
            resolve(repositoryRoot, 'scripts', file),
            resolve(dir, 'scripts', file),
        );
    }
    writeFileSync(resolve(dir, 'empty.npmrc'), '');
    writeFileSync(resolve(dir, 'empty-global.npmrc'), '');
    return dir;
}

/** Run the real `npm run deps:relock` in `dir` against the stand-in. */
function relock(
    dir: string,
    overrides: Record<string, string> = {},
): Promise<{ status: number; output: string }> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined || /^npm_/i.test(key)) continue;
        if (key.startsWith('EZCLASSIFY_')) continue;
        env[key] = value;
    }
    Object.assign(env, {
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
        npm_config_registry: `${origin}/`,
        npm_config_userconfig: resolve(dir, 'empty.npmrc'),
        npm_config_globalconfig: resolve(dir, 'empty-global.npmrc'),
        npm_config_cache: resolve(dir, '.npm-cache'),
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
        EZCLASSIFY_DEPENDENCY_AGE_REGISTRY: origin,
        EZCLASSIFY_DEPENDENCY_AGE_ADVISORY_API: origin,
        EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES:
            'https://npm.pkg.github.com',
        EZCLASSIFY_DEPENDENCY_AGE_OVERALL_TIMEOUT_MS: '60000',
        BASE_SHA: '',
        GITHUB_EVENT_PATH: '',
        ...overrides,
    });
    return new Promise((settle) => {
        execFile(
            'npm',
            ['run', 'deps:relock'],
            { cwd: dir, env, encoding: 'utf8', timeout: 120_000 },
            (error, stdout, stderr) =>
                settle({
                    status:
                        error === null
                            ? 0
                            : typeof error.code === 'number'
                              ? error.code
                              : 1,
                    output: `${stdout}${stderr}`,
                }),
        );
    });
}

/** `name` to the versions the written lockfile locks. */
function locked(dir: string): Record<string, string[]> {
    const lockfile = JSON.parse(
        readFileSync(resolve(dir, 'package-lock.json'), 'utf8'),
    ) as { packages: Record<string, { version?: string }> };
    const found: Record<string, string[]> = {};
    for (const [path, entry] of Object.entries(lockfile.packages)) {
        if (path === '' || entry.version === undefined) continue;
        const name = path.slice(path.lastIndexOf('node_modules/') + 13);
        (found[name] ??= []).push(entry.version);
    }
    return found;
}

describe('deps:relock security fix selection', () => {
    it('selects and admits the lowest young fix for a vulnerable transitive version, and no ordinary young release', async () => {
        packages = {
            mid: { '1.0.0': { age: OLD, dependencies: { leaf: '^1.0.0' } } },
            leaf: {
                '1.0.0': { age: OLD },
                '1.0.1': { age: YOUNG },
                '1.0.2': { age: YOUNG - 1 },
            },
            other: { '1.0.0': { age: OLD }, '1.0.1': { age: YOUNG } },
        };
        advisories['leaf@1.0.0'] = [fixedIn('leaf', 'GHSA-test-leaf', '1.0.1')];
        const dir = project({ mid: '^1.0.0', other: '^1.0.0' });
        const manifest = readFileSync(resolve(dir, 'package.json'), 'utf8');

        const result = await relock(dir);

        expect(result.output).toContain(
            'Security fix selection: leaf@1.0.1 replaces 1.0.0; GHSA-test-leaf fixed in 1.0.1.',
        );
        expect(result.output).toContain(
            'Dependency quarantine security fix: leaf@1.0.1 replaces 1.0.0; GHSA-test-leaf fixed in 1.0.1.',
        );
        expect(result.output).toContain('Admitted 1 security fix(es)');
        expect(result.status).toBe(0);
        expect(locked(dir)).toEqual({
            mid: ['1.0.0'],
            leaf: ['1.0.1'],
            other: ['1.0.0'],
        });
        expect(readFileSync(resolve(dir, 'package.json'), 'utf8')).toBe(
            manifest,
        );
    }, 120_000);

    it('asks one batch query and selects nothing when no resolved version has an advisory', async () => {
        packages = {
            leaf: { '1.0.0': { age: OLD }, '1.0.1': { age: YOUNG } },
        };
        const dir = project({ leaf: '^1.0.0' });

        const result = await relock(dir);

        expect(result.status).toBe(0);
        expect(result.output).toContain(
            'Security fix selection: no advisory affects the 1 resolved package version(s).',
        );
        expect(advisoryRequests).toEqual(['/v1/querybatch']);
        expect(locked(dir)).toEqual({ leaf: ['1.0.0'] });
    }, 120_000);

    it('keeps the cutoff version when the young release is no proven fix', async () => {
        packages = {
            leaf: { '1.0.0': { age: OLD }, '1.0.1': { age: YOUNG } },
        };
        advisories['leaf@1.0.0'] = [
            {
                id: 'GHSA-test-open',
                affected: [
                    {
                        package: { name: 'leaf', ecosystem: 'npm' },
                        ranges: [
                            { type: 'SEMVER', events: [{ introduced: '0' }] },
                        ],
                    },
                ],
            },
        ];
        const dir = project({ leaf: '^1.0.0' });

        const result = await relock(dir);

        expect(result.status).toBe(0);
        expect(result.output).toContain(
            'Security fix selection: leaf@1.0.0 has an advisory and no version inside the window is an admitted fix; it stays.',
        );
        expect(locked(dir)).toEqual({ leaf: ['1.0.0'] });
    }, 120_000);

    it('keeps the cutoff version and says so when a dependent range does not select the fix', async () => {
        packages = {
            mid: { '1.0.0': { age: OLD, dependencies: { leaf: '1.0.0' } } },
            leaf: { '1.0.0': { age: OLD }, '1.0.1': { age: YOUNG } },
        };
        advisories['leaf@1.0.0'] = [fixedIn('leaf', 'GHSA-test-leaf', '1.0.1')];
        const dir = project({ mid: '^1.0.0' });

        const result = await relock(dir);

        expect(result.status).toBe(0);
        expect(result.output).toContain(
            "Security fix selection: leaf@1.0.1 not taken: the dependents' ranges do not select it",
        );
        expect(result.output).not.toContain('replaces');
        expect(locked(dir)).toEqual({ mid: ['1.0.0'], leaf: ['1.0.0'] });
    }, 120_000);

    it('puts the cutoff lockfile back when the fix brings in an ordinary young release', async () => {
        packages = {
            leaf: {
                '1.0.0': { age: OLD },
                '1.0.1': { age: YOUNG, dependencies: { sub: '^1.1.0' } },
            },
            sub: { '1.0.0': { age: OLD }, '1.1.0': { age: YOUNG } },
        };
        advisories['leaf@1.0.0'] = [fixedIn('leaf', 'GHSA-test-leaf', '1.0.1')];
        const dir = project({ leaf: '^1.0.0' });

        const result = await relock(dir);

        expect(result.status).toBe(0);
        expect(result.output).toContain(
            'Security fix selection: leaf@1.0.1 not taken: the dependency age gate refused the result',
        );
        expect(result.output).toContain('sub@1.1.0 published');
        expect(locked(dir)).toEqual({ leaf: ['1.0.0'] });
    }, 120_000);

    it('lets the cutoff resolve stand and says so when the advisory source is down', async () => {
        packages = {
            leaf: { '1.0.0': { age: OLD }, '1.0.1': { age: YOUNG } },
        };
        advisories['leaf@1.0.0'] = [fixedIn('leaf', 'GHSA-test-leaf', '1.0.1')];
        advisoryDown = true;
        const dir = project({ leaf: '^1.0.0' });

        const result = await relock(dir);

        expect(result.status).toBe(0);
        expect(result.output).toMatch(
            /Security fix selection: the advisory source could not be read \(.*500.*\); the cutoff resolve stands\./,
        );
        expect(locked(dir)).toEqual({ leaf: ['1.0.0'] });
    }, 120_000);

    it('lets the cutoff resolve stand when the advisory source passes the time bound', async () => {
        packages = {
            leaf: { '1.0.0': { age: OLD }, '1.0.1': { age: YOUNG } },
        };
        advisories['leaf@1.0.0'] = [fixedIn('leaf', 'GHSA-test-leaf', '1.0.1')];
        advisoryStalled = true;
        const dir = project({ leaf: '^1.0.0' });

        const result = await relock(dir, {
            EZCLASSIFY_DEPENDENCY_AGE_OVERALL_TIMEOUT_MS: '1000',
        });

        expect(result.status).toBe(0);
        expect(result.output).toContain(
            'Security fix selection: the advisory source could not be read (the run passed its 1000 ms time bound); the cutoff resolve stands.',
        );
        expect(locked(dir)).toEqual({ leaf: ['1.0.0'] });
    }, 120_000);
});
