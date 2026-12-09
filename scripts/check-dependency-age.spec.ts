/**
 * Contract tests for check-dependency-age.mjs, the third-party publish-date
 * quarantine.
 *
 * Hermetic: the guard is pointed at a throwaway lockfile whose `resolved` URLs
 * name a local http server standing in for a registry, so no test reaches the
 * network.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guard = resolve(repositoryRoot, 'scripts/check-dependency-age.mjs');

const DAY_MS = 86_400_000;
const publishTimes: Record<string, Record<string, string>> = {};
/**
 * OSV stand-in: `name@version` to the advisory records it answers with. A name
 * starting `down-` answers 500; one starting `garbled-` answers a wrong shape.
 */
const advisories: Record<string, Array<Record<string, unknown>>> = {};
/**
 * Every package name the OSV stand-in was queried about, to prove what was not
 * asked.
 */
const osvQueried: string[] = [];
/** OSV record stand-in for `GET /v1/vulns/{id}`. */
const advisoryDetails: Record<string, unknown> = {};

let server: Server;
let registry: string;

function isoDaysAgo(days: number): string {
    return new Date(Date.now() - days * DAY_MS).toISOString();
}

beforeAll(async () => {
    server = createServer((req, res) => {
        const detail = /^\/v1\/vulns\/([^/]+)$/.exec(req.url ?? '');
        if (req.method === 'GET' && detail) {
            const id = decodeURIComponent(detail[1] ?? '');
            if (advisoryDetails[id] === undefined) {
                res.writeHead(404).end('{}');
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(advisoryDetails[id]));
            return;
        }
        if (req.method === 'POST' && req.url === '/v1/query') {
            let text = '';
            req.on('data', (chunk) => (text += chunk));
            req.on('end', () => {
                const { version, package: pkg } = JSON.parse(text) as {
                    version: string;
                    package: { name: string; ecosystem: string };
                };
                osvQueried.push(pkg.name);
                if (pkg.name.startsWith('down-')) {
                    res.writeHead(500).end('{}');
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                if (pkg.name.startsWith('garbled-')) {
                    res.end('{"vulns":"none"}');
                    return;
                }
                if (pkg.name.startsWith('bodyarr-')) {
                    res.end('[]');
                    return;
                }
                if (pkg.name.startsWith('badtoken-')) {
                    res.end('{"vulns":[],"next_page_token":5}');
                    return;
                }
                if (pkg.name.startsWith('loop-')) {
                    res.end('{"vulns":[],"next_page_token":"more"}');
                    return;
                }
                res.end(
                    JSON.stringify({
                        vulns:
                            advisories[
                                `${pkg.ecosystem}:${pkg.name}@${version}`
                            ] ?? [],
                    }),
                );
            });
            return;
        }
        const name = decodeURIComponent((req.url ?? '/').slice(1));
        if (name.startsWith('stalled-')) {
            // Accepts the request and never answers, until the test ends.
            res.on('close', () => undefined);
            return;
        }
        const times = publishTimes[name];
        if (!times) {
            res.writeHead(404).end('{}');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name, time: times }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (address === null || typeof address === 'string')
        throw new Error('fake registry did not bind a port');
    registry = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
    await new Promise<void>((done, fail) =>
        server.close((err) => (err ? fail(err) : done())),
    );
});

/**
 * Write a lockfile naming the given packages and return its path. Each entry is
 * `[name, version]`; `resolved` points at the fake registry.
 */
function lockfileWith(entries: Array<[string, string]>): string {
    const dir = mkdtempSync(resolve(tmpdir(), 'ezclassify-dependency-age-'));
    const packages: Record<string, unknown> = {
        '': { name: 'fixture', version: '1.0.0' },
    };
    for (const [name, version] of entries) {
        packages[`node_modules/${name}`] = {
            version,
            resolved: `${registry}/${name}/-/${name}-${version}.tgz`,
        };
    }
    const path = resolve(dir, 'package-lock.json');
    writeFileSync(
        path,
        JSON.stringify({ name: 'fixture', lockfileVersion: 3, packages }),
    );
    return path;
}

/** Write a lockfile with the given `packages` entries and return its path. */
function lockfileAt(entries: Record<string, unknown>): string {
    const dir = mkdtempSync(resolve(tmpdir(), 'ezclassify-dependency-age-'));
    const path = resolve(dir, 'package-lock.json');
    writeFileSync(
        path,
        JSON.stringify({
            name: 'fixture',
            lockfileVersion: 3,
            packages: {
                '': { name: 'fixture', version: '1.0.0' },
                ...entries,
            },
        }),
    );
    return path;
}

/**
 * Run the guard against a lockfile.
 *
 * Asynchronous on purpose: the fake registry is served from this same process,
 * so a synchronous spawn would block the event loop and the guard's fetch would
 * never be answered.
 */
function run(
    lockfile: string,
    envOverrides: Record<string, string> = {},
): Promise<{ status: number; output: string }> {
    return new Promise((settle) => {
        execFile(
            process.execPath,
            [guard],
            {
                cwd: repositoryRoot,
                env: {
                    ...process.env,
                    EZCLASSIFY_DEPENDENCY_AGE_LOCKFILE: lockfile,
                    EZCLASSIFY_DEPENDENCY_AGE_REGISTRY: registry,
                    // Declares the fake registry as first-party by default so
                    // most tests can exercise the exemption without touching
                    // the host's npm config. The impostor-registry test
                    // overrides this to a registry the entry does NOT
                    // resolve from, which is the case the exemption must
                    // reject.
                    EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES: registry,
                    EZCLASSIFY_DEPENDENCY_AGE_ADVISORY_API: registry,
                    EZCLASSIFY_DEPENDENCY_AGE_BASE_REF: '',
                    BASE_SHA: '',
                    GITHUB_EVENT_PATH: '',
                    ...envOverrides,
                },
                encoding: 'utf8',
            },
            (error, stdout, stderr) => {
                const status =
                    error === null
                        ? 0
                        : ((error as { code?: number }).code ?? 1);
                settle({ status, output: `${stdout}${stderr}` });
            },
        );
    });
}

describe('third-party dependency quarantine guard', () => {
    it('accepts a third-party package published outside the window', async () => {
        publishTimes['settled-lib'] = { '1.2.3': isoDaysAgo(30) };
        const result = await run(lockfileWith([['settled-lib', '1.2.3']]));
        expect(result.status).toBe(0);
        expect(result.output).toContain('Dependency quarantine passed');
    });

    it('rejects a third-party package published inside the window', async () => {
        publishTimes['fresh-lib'] = { '9.9.9': isoDaysAgo(1) };
        const result = await run(lockfileWith([['fresh-lib', '9.9.9']]));
        expect(result.status).toBe(1);
        expect(result.output).toContain('fresh-lib@9.9.9');
        expect(result.output).toContain('published less than 7 day(s) ago');
    });

    it('exempts first-party packages, the case npm could not express', async () => {
        // The whole reason this guard exists instead of `min-release-age`:
        // a package we published seconds ago must still install.
        publishTimes['@ezclassify/rest-client'] = {
            '1.0.0': new Date().toISOString(),
        };
        const result = await run(
            lockfileWith([['@ezclassify/rest-client', '1.0.0']]),
        );
        expect(result.status).toBe(0);
        expect(result.output).toContain('Dependency quarantine passed');
    });

    it('does NOT exempt an @ezclassify/*-named package served from a non-first-party registry', async () => {
        // Exemption requires both a first-party package name and a trusted
        // registry origin. A matching name from an untrusted registry remains
        // subject to quarantine.
        publishTimes['@ezclassify/engine'] = {
            '9.9.9': new Date().toISOString(),
        };
        const result = await run(
            lockfileWith([['@ezclassify/engine', '9.9.9']]),
            // Declares a DIFFERENT registry as first-party, so the fake
            // server this entry resolves from is not on the allowlist.
            {
                EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES:
                    'https://npm.pkg.github.com',
            },
        );
        expect(result.status).toBe(1);
        expect(result.output).toContain('@ezclassify/engine@9.9.9');
        expect(result.output).toContain('published less than 7 day(s) ago');
    });

    it('exempts a first-party entry with no resolved URL without asking any registry', async () => {
        // `deps:relock` strips `resolved` from every first-party entry, so
        // this is the ordinary shape of one. It is taken to come from the
        // registry npm resolves the scope through, which the guard trusts,
        // so it is exempt without a request: the fake registry knows no
        // such package and would answer 404.
        const result = await run(
            lockfileAt({
                'node_modules/@ezclassify/types': { version: '1.0.0' },
            }),
        );
        expect(result.status).toBe(0);
        expect(result.output).toContain('Dependency quarantine passed');
    });

    it('exempts a first-party entry when public npm is the configured scope registry', async () => {
        // A normalized lock entry uses the configured first-party origin.
        // The fake default registry keeps a refusal observable without any
        // public npm request.
        publishTimes['@ezclassify/fresh'] = {
            '1.0.0': new Date().toISOString(),
        };
        const result = await run(
            lockfileAt({
                'node_modules/@ezclassify/fresh': { version: '1.0.0' },
            }),
            {
                EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES:
                    'https://registry.npmjs.org',
            },
        );
        expect(result.status).toBe(0);
        expect(result.output).toContain('Dependency quarantine passed');

        const pinned = await run(
            lockfileAt({
                'node_modules/@ezclassify/fresh': {
                    version: '1.0.0',
                    resolved:
                        'https://registry.npmjs.org/@ezclassify/fresh/-/fresh-1.0.0.tgz',
                },
            }),
            {
                EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES:
                    'https://registry.npmjs.org',
            },
        );
        expect(pinned.status).toBe(0);
        const npmDirectory = mkdtempSync(
            resolve(tmpdir(), 'ezclassify-npm-config-'),
        );
        const npm = resolve(npmDirectory, 'npm');
        writeFileSync(
            npm,
            `#!/bin/sh\nif [ "$3" = "@ezclassify:registry" ]; then echo undefined; else echo ${registry}; fi\n`,
        );
        chmodSync(npm, 0o755);
        const defaultRegistry = await run(
            lockfileAt({
                'node_modules/@ezclassify/fresh': {
                    version: '1.0.0',
                    resolved: `${registry}/@ezclassify/fresh/-/fresh-1.0.0.tgz`,
                },
            }),
            {
                EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES: '',
                PATH: `${npmDirectory}:${process.env.PATH}`,
            },
        );
        expect(defaultRegistry.status).toBe(0);
        expect(defaultRegistry.output).toContain(
            'Dependency quarantine passed',
        );
    });

    it('checks entries that carry no resolved URL', async () => {
        // `npm install --package-lock-only` (what `deps:relock` runs) omits
        // `resolved` on most entries. Treating a missing `resolved` as
        // "not a registry package" skipped the majority of the real tree.
        publishTimes['lock-only-lib'] = { '3.0.0': isoDaysAgo(1) };
        const dir = mkdtempSync(
            resolve(tmpdir(), 'ezclassify-dependency-age-'),
        );
        const path = resolve(dir, 'package-lock.json');
        writeFileSync(
            path,
            JSON.stringify({
                name: 'fixture',
                lockfileVersion: 3,
                packages: {
                    '': { name: 'fixture', version: '1.0.0' },
                    'libs/demo': { name: 'demo', version: '1.0.0' },
                    'libs/demo/node_modules/lock-only-lib': {
                        version: '3.0.0',
                    },
                },
            }),
        );
        const result = await run(path);
        expect(result.status).toBe(1);
        expect(result.output).toContain('lock-only-lib@3.0.0');
    });

    it('fails when the registry reports no publish date for a version', async () => {
        publishTimes['silent-lib'] = { '1.0.0': isoDaysAgo(30) };
        const result = await run(lockfileWith([['silent-lib', '2.0.0']]));
        expect(result.status).toBe(1);
        expect(result.output).toContain('no publish date for silent-lib@2.0.0');
    });

    it('fails loudly when the registry cannot be reached', async () => {
        // Points at a port nothing is listening on: an unreachable registry
        // must be an error, never a silent pass.
        const unreachable = lockfileWith([]);
        writeFileSync(
            unreachable,
            JSON.stringify({
                name: 'fixture',
                lockfileVersion: 3,
                packages: {
                    '': { name: 'fixture', version: '1.0.0' },
                    'node_modules/settled-lib': {
                        version: '1.2.3',
                        resolved:
                            'http://127.0.0.1:1/settled-lib/-/settled-lib-1.2.3.tgz',
                    },
                },
            }),
        );
        const result = await run(unreachable);
        expect(result.status).toBe(1);
        expect(result.output).toContain('Could not reach http://127.0.0.1:1');
    });

    it('still reports a real violation found alongside an unreachable package', async () => {
        // An unreachable entry listed first must not discard the genuine
        // violation from the reachable entry that follows it.
        publishTimes['fresh-lib'] = { '9.9.9': isoDaysAgo(1) };
        const dir = mkdtempSync(
            resolve(tmpdir(), 'ezclassify-dependency-age-'),
        );
        const path = resolve(dir, 'package-lock.json');
        writeFileSync(
            path,
            JSON.stringify({
                name: 'fixture',
                lockfileVersion: 3,
                packages: {
                    '': { name: 'fixture', version: '1.0.0' },
                    'node_modules/unreachable-lib': {
                        version: '1.0.0',
                        resolved:
                            'http://127.0.0.1:1/unreachable-lib/-/unreachable-lib-1.0.0.tgz',
                    },
                    'node_modules/fresh-lib': {
                        version: '9.9.9',
                        resolved: `${registry}/fresh-lib/-/fresh-lib-9.9.9.tgz`,
                    },
                },
            }),
        );
        const result = await run(path);
        expect(result.status).toBe(1);
        expect(result.output).toContain('Could not reach http://127.0.0.1:1');
        expect(result.output).toContain('fresh-lib@9.9.9');
        expect(result.output).toContain('published less than 7 day(s) ago');
    });

    it('says when each refused release clears the window', async () => {
        const published = new Date(Date.now() - 2 * DAY_MS);
        publishTimes['clearing-lib'] = { '1.0.0': published.toISOString() };
        const result = await run(lockfileWith([['clearing-lib', '1.0.0']]));
        const clears = new Date(published.getTime() + 7 * DAY_MS).toISOString();
        expect(result.status).toBe(1);
        expect(result.output).toContain(`clears ${clears}`);
    });

    it('fails once the overall bound passes instead of waiting on a stalled registry', async () => {
        publishTimes['quick-lib'] = { '1.0.0': isoDaysAgo(30) };
        const started = Date.now();
        const result = await run(
            lockfileWith([
                ['stalled-lib', '1.0.0'],
                ['quick-lib', '1.0.0'],
            ]),
            { EZCLASSIFY_DEPENDENCY_AGE_OVERALL_TIMEOUT_MS: '500' },
        );
        expect(result.status).toBe(1);
        expect(result.output).toContain('stalled-lib@1.0.0');
        expect(Date.now() - started).toBeLessThan(10_000);
    });
});

describe('dependency quarantine, security fixes and unchanged entries inside the window', () => {
    const ORIGIN_AGES: Record<string, number> = {
        '0.9.0': 90,
        '1.0.0': 90,
        '1.5.0': 90,
        '2.0.0': 90,
        '1.0.1': 1,
        '1.0.3': 1,
        '1.6.0': 1,
        '2.0.1': 1,
    };

    interface Locked {
        name: string;
        version: string;
        integrity?: string | null;
        origin?: string;
    }

    function lockOf(entries: Locked[]): string {
        const packages: Record<string, unknown> = {
            '': { name: 'fixture', version: '1.0.0' },
        };
        entries.forEach((entry, index) => {
            const origin = entry.origin ?? registry;
            const path =
                index === 0 || entries[0]?.name !== entry.name
                    ? `node_modules/${entry.name}`
                    : `node_modules/holder${index}/node_modules/${entry.name}`;
            packages[path] = {
                version: entry.version,
                resolved: `${origin}/${entry.name}/-/${entry.name}-${entry.version}.tgz`,
                ...(entry.integrity === null
                    ? {}
                    : { integrity: entry.integrity ?? 'sha512-aaaa' }),
            };
        });
        return JSON.stringify({
            name: 'fixture',
            lockfileVersion: 3,
            packages,
        });
    }

    const lockText = (name: string, version: string, integrity?: string) =>
        lockOf([{ name, version, integrity }]);

    const record = (
        id: string,
        name: string,
        events: Array<Record<string, string>>,
        extra: Record<string, unknown> = {},
    ) => ({
        id,
        affected: [
            {
                package: { name, ecosystem: 'npm' },
                ranges: [{ type: 'SEMVER', events }],
            },
        ],
        ...extra,
    });

    const fixedAt = (name: string, id: string, fixed = '1.0.1') =>
        record(id, name, [{ introduced: '0' }, { fixed }]);

    /**
     * Records for a replaced version, keyed the way the OSV stand-in looks them
     * up.
     */
    const advise = (name: string, version: string, ...records: unknown[]) => {
        advisories[`npm:${name}@${version}`] = records as Array<
            Record<string, unknown>
        >;
    };

    function git(dir: string, ...args: string[]): string {
        return execFileSync(
            'git',
            [
                '-c',
                'user.name=t',
                '-c',
                'user.email=t@example.test',
                '-C',
                dir,
                ...args,
            ],
            { encoding: 'utf8' },
        ).trim();
    }

    /**
     * A throwaway git repository whose first commit holds `base` and whose
     * second holds `head`.
     */
    function repositoryWith(base: string, head: string): string {
        const dir = mkdtempSync(
            resolve(tmpdir(), 'ezclassify-dependency-age-git-'),
        );
        git(dir, 'init', '-q');
        for (const contents of [base, head]) {
            writeFileSync(resolve(dir, 'package-lock.json'), contents);
            git(dir, 'add', '-A');
            git(dir, 'commit', '-q', '--allow-empty', '-m', 'lock');
        }
        return resolve(dir, 'package-lock.json');
    }

    function publish(name: string) {
        const times: Record<string, string> = {};
        for (const [version, age] of Object.entries(ORIGIN_AGES)) {
            times[version] = isoDaysAgo(age);
        }
        publishTimes[name] = times;
    }

    /** Run the gate over a head against a base, naming the base by ref. */
    function runFix(name: string, base: string, head: string) {
        publish(name);
        return run(repositoryWith(base, head), {
            EZCLASSIFY_DEPENDENCY_AGE_BASE_REF: 'HEAD~1',
        });
    }

    const refused = (output: string, label: string) =>
        expect(output).toContain(`${label} published`);

    it('admits a young version whose every advisory is closed by a fixed event at or below it', async () => {
        advise(
            'fix-pkg',
            '1.0.0',
            fixedAt('fix-pkg', 'GHSA-aaaa-bbbb-cccc'),
            fixedAt('fix-pkg', 'GHSA-dddd-eeee-ffff'),
        );
        const result = await runFix(
            'fix-pkg',
            lockText('fix-pkg', '1.0.0'),
            lockText('fix-pkg', '1.0.3'),
        );
        expect(result.status).toBe(0);
        expect(result.output).toContain(
            'security fix: fix-pkg@1.0.3 replaces 1.0.0; GHSA-aaaa-bbbb-cccc fixed in 1.0.1, GHSA-dddd-eeee-ffff fixed in 1.0.1.',
        );
        expect(result.output).toContain('Admitted 1 security fix(es)');
    });

    it('credits the fix that closes the interval holding the replaced version, among two intervals', async () => {
        const twoIntervals = record('GHSA-2222-2222-2222', 'two-pkg', [
            { introduced: '0' },
            { fixed: '1.0.1' },
            { introduced: '1.5.0' },
            { fixed: '1.6.0' },
        ]);
        advise('two-pkg', '1.5.0', twoIntervals);
        const admitted = await runFix(
            'two-pkg',
            lockText('two-pkg', '1.5.0'),
            lockText('two-pkg', '1.6.0'),
        );
        expect(admitted.status).toBe(0);
        expect(admitted.output).toContain('GHSA-2222-2222-2222 fixed in 1.6.0');

        // 1.0.3 is above the first fix but the replaced 1.5.0 sits in the
        // second interval, which closes at 1.6.0: a different fix is no credit.
        const other = await runFix(
            'two-pkg',
            lockText('two-pkg', '1.5.0'),
            lockText('two-pkg', '1.0.3'),
        );
        expect(other.status).toBe(1);
        refused(other.output, 'two-pkg@1.0.3');
    });

    it('refuses a candidate that another entry of the advisory still affects', async () => {
        const second = {
            package: { name: 'entry-pkg', ecosystem: 'npm' },
            ranges: [
                {
                    type: 'SEMVER',
                    events: [{ introduced: '1.0.1' }, { fixed: '2.0.0' }],
                },
            ],
        };
        const base = fixedAt('entry-pkg', 'GHSA-3333-3333-3333');
        base.affected.push(second as never);
        advise('entry-pkg', '1.0.0', base);
        const result = await runFix(
            'entry-pkg',
            lockText('entry-pkg', '1.0.0'),
            lockText('entry-pkg', '1.0.1'),
        );
        expect(result.status).toBe(1);
        refused(result.output, 'entry-pkg@1.0.1');
    });

    it('refuses when a range cannot be evaluated', async () => {
        advise(
            'unevaluable-pkg',
            '1.0.0',
            record('GHSA-4444-4444-4444', 'unevaluable-pkg', [
                { introduced: '0' },
                { fixed: 'not-a-version' },
            ]),
        );
        const result = await runFix(
            'unevaluable-pkg',
            lockText('unevaluable-pkg', '1.0.0'),
            lockText('unevaluable-pkg', '1.0.1'),
        );
        expect(result.status).toBe(1);
        refused(result.output, 'unevaluable-pkg@1.0.1');
    });

    it('refuses when the advisory has no fixed event, or only last_affected', async () => {
        for (const [name, events] of [
            ['open-pkg', [{ introduced: '0' }]],
            ['lastaff-pkg', [{ introduced: '0' }, { last_affected: '1.0.0' }]],
        ] as const) {
            advise(
                name,
                '1.0.0',
                record('GHSA-5555-5555-5555', name, [...events]),
            );
            const result = await runFix(
                name,
                lockText(name, '1.0.0'),
                lockText(name, '1.0.1'),
            );
            expect(result.status).toBe(1);
            refused(result.output, `${name}@1.0.1`);
        }
    });

    it('refuses when the version it replaces has no advisory, or the advisory is for another package', async () => {
        const clean = await runFix(
            'clean-pkg',
            lockText('clean-pkg', '1.0.0'),
            lockText('clean-pkg', '1.0.1'),
        );
        expect(clean.status).toBe(1);
        refused(clean.output, 'clean-pkg@1.0.1');

        advise(
            'foreign-pkg',
            '1.0.0',
            fixedAt('other-name', 'GHSA-6666-6666-6666'),
        );
        const foreign = await runFix(
            'foreign-pkg',
            lockText('foreign-pkg', '1.0.0'),
            lockText('foreign-pkg', '1.0.1'),
        );
        expect(foreign.status).toBe(1);
        refused(foreign.output, 'foreign-pkg@1.0.1');
    });

    it('refuses a young version that has an advisory of its own', async () => {
        advise(
            'still-pkg',
            '1.0.0',
            fixedAt('still-pkg', 'GHSA-7777-7777-7777'),
        );
        advise(
            'still-pkg',
            '1.0.1',
            fixedAt('still-pkg', 'GHSA-8888-8888-8888', '1.0.2'),
        );
        const result = await runFix(
            'still-pkg',
            lockText('still-pkg', '1.0.0'),
            lockText('still-pkg', '1.0.1'),
        );
        expect(result.status).toBe(1);
        expect(result.output).not.toContain('security fix');
    });

    it('refuses a young package that is new on the head', async () => {
        advise('new-pkg', '1.0.0', fixedAt('new-pkg', 'GHSA-9999-9999-9999'));
        const result = await runFix(
            'new-pkg',
            lockText('other-pkg', '1.0.0'),
            lockText('new-pkg', '1.0.1'),
        );
        expect(result.status).toBe(1);
        refused(result.output, 'new-pkg@1.0.1');
    });

    it('refuses a candidate whose lockfile records no integrity', async () => {
        advise(
            'noint-pkg',
            '1.0.0',
            fixedAt('noint-pkg', 'GHSA-0000-1111-2222'),
        );
        const result = await runFix(
            'noint-pkg',
            lockText('noint-pkg', '1.0.0'),
            lockOf([{ name: 'noint-pkg', version: '1.0.1', integrity: null }]),
        );
        expect(result.status).toBe(1);
        refused(result.output, 'noint-pkg@1.0.1');
    });

    it('refuses without a readable base lockfile or base ref', async () => {
        advise(
            'unbased-pkg',
            '1.0.0',
            fixedAt('unbased-pkg', 'GHSA-1212-1212-1212'),
        );
        publish('unbased-pkg');
        const noRef = await run(
            repositoryWith(
                lockText('unbased-pkg', '1.0.0'),
                lockText('unbased-pkg', '1.0.1'),
            ),
        );
        expect(noRef.status).toBe(1);
        refused(noRef.output, 'unbased-pkg@1.0.1');

        const unreadable = await runFix(
            'unbased-pkg',
            'not json',
            lockText('unbased-pkg', '1.0.1'),
        );
        expect(unreadable.status).toBe(1);
        refused(unreadable.output, 'unbased-pkg@1.0.1');
    });

    it('refuses when the replaced version is still locked, or came from another registry', async () => {
        advise('kept-pkg', '1.0.0', fixedAt('kept-pkg', 'GHSA-1313-1313-1313'));
        const kept = await runFix(
            'kept-pkg',
            lockText('kept-pkg', '1.0.0'),
            lockOf([
                { name: 'kept-pkg', version: '1.0.1' },
                { name: 'kept-pkg', version: '1.0.0' },
            ]),
        );
        expect(kept.status).toBe(1);
        refused(kept.output, 'kept-pkg@1.0.1');

        advise(
            'mirror-pkg',
            '1.0.0',
            fixedAt('mirror-pkg', 'GHSA-1414-1414-1414'),
        );
        const mirror = await runFix(
            'mirror-pkg',
            lockOf([
                {
                    name: 'mirror-pkg',
                    version: '1.0.0',
                    origin: 'https://mirror.example',
                },
            ]),
            lockText('mirror-pkg', '1.0.1'),
        );
        expect(mirror.status).toBe(1);
        refused(mirror.output, 'mirror-pkg@1.0.1');
    });

    it('ignores a withdrawn advisory, in the query or in its detail record', async () => {
        advise(
            'withdrawn-pkg',
            '1.0.0',
            fixedAt('withdrawn-pkg', 'GHSA-1515-1515-1515', '1.0.1'),
        );
        (advisories['npm:withdrawn-pkg@1.0.0']![0] as Record<string, unknown>)[
            'withdrawn'
        ] = '2026-11-01T00:00:00Z';
        const inQuery = await runFix(
            'withdrawn-pkg',
            lockText('withdrawn-pkg', '1.0.0'),
            lockText('withdrawn-pkg', '1.0.1'),
        );
        expect(inQuery.status).toBe(1);
        expect(inQuery.output).not.toContain('security fix');

        advise('withdrawn-detail-pkg', '1.0.0', { id: 'GHSA-1616-1616-1616' });
        advisoryDetails['GHSA-1616-1616-1616'] = {
            ...fixedAt('withdrawn-detail-pkg', 'GHSA-1616-1616-1616'),
            withdrawn: '2026-11-01T00:00:00Z',
        };
        const inDetail = await runFix(
            'withdrawn-detail-pkg',
            lockText('withdrawn-detail-pkg', '1.0.0'),
            lockText('withdrawn-detail-pkg', '1.0.1'),
        );
        expect(inDetail.status).toBe(1);
        expect(inDetail.output).not.toContain('security fix');
    });

    it('completes an advisory that carries only an id from its detail record', async () => {
        advise('detail-pkg', '1.0.0', { id: 'GHSA-1717-1717-1717' });
        advisoryDetails['GHSA-1717-1717-1717'] = fixedAt(
            'detail-pkg',
            'GHSA-1717-1717-1717',
        );
        const result = await runFix(
            'detail-pkg',
            lockText('detail-pkg', '1.0.0'),
            lockText('detail-pkg', '1.0.1'),
        );
        expect(result.status).toBe(0);
        expect(result.output).toContain('GHSA-1717-1717-1717 fixed in 1.0.1');
    });

    it('fails and names the package when the source is down or malformed', async () => {
        advise('mismatch-pkg', '1.0.0', { id: 'GHSA-1818-1818-1818' });
        advisoryDetails['GHSA-1818-1818-1818'] = fixedAt(
            'mismatch-pkg',
            'GHSA-other',
        );
        advise('badaffected-pkg', '1.0.0', { id: 'GHSA-1919-1919-1919' });
        advisoryDetails['GHSA-1919-1919-1919'] = {
            id: 'GHSA-1919-1919-1919',
            affected: 'all',
        };
        advise('noid-pkg', '1.0.0', {} as never);
        advise('badwithdrawn-pkg', '1.0.0', {
            ...fixedAt('badwithdrawn-pkg', 'GHSA-2020-2020-2020'),
            withdrawn: true,
        });
        for (const name of [
            'down-pkg',
            'garbled-pkg',
            'bodyarr-pkg',
            'badtoken-pkg',
            'loop-pkg',
            'mismatch-pkg',
            'badaffected-pkg',
            'noid-pkg',
            'badwithdrawn-pkg',
        ]) {
            const result = await runFix(
                name,
                lockText(name, '1.0.0'),
                lockText(name, '1.0.1'),
            );
            expect(result.status, name).toBe(1);
            expect(result.output).toContain(
                `${name}@1.0.1: the advisory source could not confirm a security fix`,
            );
        }
    }, 60_000);

    const gitRange = { type: 'GIT', events: [{ introduced: '0' }] };

    it('keeps the window for a GIT-only entry, even beside another advisory that proves a fix', async () => {
        advise(
            'gitonly-pkg',
            '1.0.0',
            fixedAt('gitonly-pkg', 'GHSA-4040-4040-4040'),
            {
                id: 'GHSA-4141-4141-4141',
                affected: [
                    {
                        package: { name: 'gitonly-pkg', ecosystem: 'npm' },
                        ranges: [gitRange],
                    },
                ],
            },
        );
        const result = await runFix(
            'gitonly-pkg',
            lockText('gitonly-pkg', '1.0.0'),
            lockText('gitonly-pkg', '1.0.1'),
        );
        expect(result.status).toBe(1);
        refused(result.output, 'gitonly-pkg@1.0.1');
    });

    it('settles a GIT-only entry by its versions list', async () => {
        const gitOnly = (name: string, id: string, versions: string[]) => ({
            id,
            affected: [
                {
                    package: { name, ecosystem: 'npm' },
                    ranges: [gitRange],
                    versions,
                },
            ],
        });
        advise(
            'listed-pkg',
            '1.0.0',
            fixedAt('listed-pkg', 'GHSA-4242-4242-4242'),
            gitOnly('listed-pkg', 'GHSA-4343-4343-4343', ['0.9.0']),
        );
        const unlisted = await runFix(
            'listed-pkg',
            lockText('listed-pkg', '1.0.0'),
            lockText('listed-pkg', '1.0.1'),
        );
        expect(unlisted.status).toBe(0);
        expect(unlisted.output).toContain('GHSA-4242-4242-4242 fixed in 1.0.1');

        advise(
            'named-pkg',
            '1.0.0',
            fixedAt('named-pkg', 'GHSA-4444-0000-0000'),
            gitOnly('named-pkg', 'GHSA-4545-4545-4545', ['1.0.0']),
        );
        const named = await runFix(
            'named-pkg',
            lockText('named-pkg', '1.0.0'),
            lockText('named-pkg', '1.0.1'),
        );
        expect(named.status).toBe(1);
        refused(named.output, 'named-pkg@1.0.1');
    });

    it('ignores package-less and other-package entries and a GIT range beside a supported one', async () => {
        const proven = fixedAt('supp-pkg', 'GHSA-4646-4646-4646');
        proven.affected.push(
            { ranges: [gitRange] } as never,
            {
                package: { name: 'other-pkg', ecosystem: 'npm' },
                ranges: [gitRange],
            } as never,
            {
                package: { name: 'supp-pkg', ecosystem: 'PyPI' },
                ranges: [gitRange],
            } as never,
        );
        (proven.affected[0] as { ranges: unknown[] }).ranges.push(gitRange);
        advise('supp-pkg', '1.0.0', proven);
        const result = await runFix(
            'supp-pkg',
            lockText('supp-pkg', '1.0.0'),
            lockText('supp-pkg', '1.0.1'),
        );
        expect(result.status).toBe(0);
        expect(result.output).toContain('GHSA-4646-4646-4646 fixed in 1.0.1');
    });

    it('compares versions lists as semantic versions and refuses a value that is not semver', async () => {
        const withList = (name: string, id: string, versions: string[]) => {
            const base = fixedAt(name, id);
            (base.affected[0] as Record<string, unknown>)['versions'] =
                versions;
            return base;
        };
        // Build metadata does not distinguish 1.0.3+build from the candidate 1.0.3.
        advise(
            'build-pkg',
            '1.0.0',
            withList('build-pkg', 'GHSA-4747-4747-4747', ['1.0.3+build']),
        );
        const build = await runFix(
            'build-pkg',
            lockText('build-pkg', '1.0.0'),
            lockText('build-pkg', '1.0.3'),
        );
        expect(build.status).toBe(1);
        refused(build.output, 'build-pkg@1.0.3');

        advise(
            'junk-pkg',
            '1.0.0',
            withList('junk-pkg', 'GHSA-4848-4848-4848', ['latest']),
        );
        const junk = await runFix(
            'junk-pkg',
            lockText('junk-pkg', '1.0.0'),
            lockText('junk-pkg', '1.0.1'),
        );
        expect(junk.status).toBe(1);
        refused(junk.output, 'junk-pkg@1.0.1');
    });

    it('credits an advisory only for the public npm origin and asks OSV nothing for another origin', async () => {
        advise(
            'origin-pkg',
            '1.0.0',
            fixedAt('origin-pkg', 'GHSA-4949-4949-4949'),
        );
        const base = lockText('origin-pkg', '1.0.0');
        const head = lockText('origin-pkg', '1.0.1');

        const publicOrigin = await runFix('origin-pkg', base, head);
        expect(publicOrigin.status).toBe(0);
        expect(osvQueried).toContain('origin-pkg');

        osvQueried.length = 0;
        publish('origin-pkg');
        // The gate's third-party registry setting names a different origin than
        // the one these artifacts resolve from, so they are not public npm.
        const other = await run(repositoryWith(base, head), {
            EZCLASSIFY_DEPENDENCY_AGE_BASE_REF: 'HEAD~1',
            EZCLASSIFY_DEPENDENCY_AGE_REGISTRY: 'https://registry.example',
        });
        expect(other.status).toBe(1);
        refused(other.output, 'origin-pkg@1.0.1');
        expect(osvQueried).not.toContain('origin-pkg');
    });

    it('admits a young artifact the base lockfile already holds unchanged, asking no advisory source', async () => {
        const held = lockText('held-pkg', '1.0.1');
        const result = await runFix('held-pkg', held, held);
        expect(result.status).toBe(0);
        expect(result.output).toContain(
            '1 package(s) already locked unchanged on the base',
        );
        expect(result.output).not.toContain('security fix:');
    });

    it('judges a fix against a base lockfile on disk, which admits nothing by holding it', async () => {
        advise('file-pkg', '1.0.0', fixedAt('file-pkg', 'GHSA-file-fix'));
        publish('file-pkg');
        publish('file-held-pkg');
        const base = lockfileAt({});
        writeFileSync(base, lockText('file-pkg', '1.0.0'));
        const head = lockfileAt({});
        writeFileSync(head, lockText('file-pkg', '1.0.3'));
        const fixed = await run(head, {
            EZCLASSIFY_DEPENDENCY_AGE_BASE_LOCKFILE: base,
        });
        expect(fixed.status).toBe(0);
        expect(fixed.output).toContain(
            'security fix: file-pkg@1.0.3 replaces 1.0.0; GHSA-file-fix fixed in 1.0.1.',
        );

        const held = lockfileAt({});
        writeFileSync(held, lockText('file-held-pkg', '1.0.1'));
        const unchanged = await run(held, {
            EZCLASSIFY_DEPENDENCY_AGE_BASE_LOCKFILE: held,
        });
        expect(unchanged.status).toBe(1);
        refused(unchanged.output, 'file-held-pkg@1.0.1');

        const missing = await run(held, {
            EZCLASSIFY_DEPENDENCY_AGE_BASE_LOCKFILE: `${held}.absent`,
        });
        expect(missing.status).toBe(1);
        expect(missing.output).toContain('could not be read');
    });

    it('keeps integrity and registry origin as part of an artifact', async () => {
        const swapped = await runFix(
            'swapped-pkg',
            lockText('swapped-pkg', '1.0.1', 'sha512-aaaa'),
            lockText('swapped-pkg', '1.0.1', 'sha512-bbbb'),
        );
        expect(swapped.status).toBe(1);
        refused(swapped.output, 'swapped-pkg@1.0.1');

        // The base holds one artifact of this version; the head also holds a
        // second, different one. Each is checked: only the second is refused.
        const both = await runFix(
            'twin-pkg',
            lockText('twin-pkg', '1.0.1', 'sha512-aaaa'),
            lockOf([
                {
                    name: 'twin-pkg',
                    version: '1.0.1',
                    integrity: 'sha512-aaaa',
                },
                {
                    name: 'twin-pkg',
                    version: '1.0.1',
                    integrity: 'sha512-bbbb',
                },
            ]),
        );
        expect(both.status).toBe(1);
        expect(both.output).toContain('1 third-party package(s)');
    });

    describe('base named by the CI event', () => {
        /**
         * An origin repository whose first commit holds `base` and whose branch
         * then advances to `advanced`, and a clone-like repository holding only
         * `head` that fetches from it. Returns the head lockfile and the
         * origin's first commit.
         */
        function eventRepositories(
            base: string,
            advanced: string,
            head: string,
        ) {
            const origin = mkdtempSync(
                resolve(tmpdir(), 'ezclassify-dependency-age-origin-'),
            );
            git(origin, 'init', '-q');
            writeFileSync(resolve(origin, 'package-lock.json'), base);
            git(origin, 'add', '-A');
            git(origin, 'commit', '-q', '-m', 'base');
            const baseSha = git(origin, 'rev-parse', 'HEAD');
            writeFileSync(resolve(origin, 'package-lock.json'), advanced);
            git(
                origin,
                'commit',
                '-q',
                '--allow-empty',
                '-a',
                '-m',
                'advanced',
            );

            const work = mkdtempSync(
                resolve(tmpdir(), 'ezclassify-dependency-age-work-'),
            );
            git(work, 'init', '-q');
            git(work, 'remote', 'add', 'origin', origin);
            writeFileSync(resolve(work, 'package-lock.json'), head);
            git(work, 'add', '-A');
            git(work, 'commit', '-q', '-m', 'head');
            return { lockfile: resolve(work, 'package-lock.json'), baseSha };
        }

        function eventFile(event: unknown): string {
            const dir = mkdtempSync(resolve(tmpdir(), 'ezclassify-event-'));
            const path = resolve(dir, 'event.json');
            writeFileSync(path, JSON.stringify(event));
            return path;
        }

        it('compares against the commit the event names even after the base branch advanced', async () => {
            advise(
                'event-pkg',
                '1.0.0',
                fixedAt('event-pkg', 'GHSA-3030-3030-3030'),
            );
            publish('event-pkg');
            const { lockfile, baseSha } = eventRepositories(
                lockText('event-pkg', '1.0.0'),
                // The advanced tip already holds the candidate, which would make
                // it read as unchanged if the moving tip were used.
                lockText('event-pkg', '1.0.1'),
                lockText('event-pkg', '1.0.1'),
            );
            const pull = await run(lockfile, {
                GITHUB_EVENT_PATH: eventFile({
                    pull_request: { base: { sha: baseSha } },
                }),
            });
            expect(pull.status).toBe(0);
            expect(pull.output).toContain('security fix: event-pkg@1.0.1');
            expect(pull.output).toContain('and 0 package(s) already locked');

            const push = await run(lockfile, {
                GITHUB_EVENT_PATH: eventFile({ before: baseSha }),
            });
            expect(push.status).toBe(0);
            expect(push.output).toContain('security fix: event-pkg@1.0.1');
        });

        it('admits nothing when the event names no readable commit', async () => {
            advise(
                'lost-pkg',
                '1.0.0',
                fixedAt('lost-pkg', 'GHSA-3131-3131-3131'),
            );
            publish('lost-pkg');
            const { lockfile } = eventRepositories(
                lockText('lost-pkg', '1.0.0'),
                lockText('lost-pkg', '1.0.0'),
                lockText('lost-pkg', '1.0.1'),
            );
            for (const event of [
                { pull_request: { base: { sha: 'a'.repeat(40) } } },
                { before: '0'.repeat(40) },
                { before: 'main' },
            ]) {
                const result = await run(lockfile, {
                    GITHUB_EVENT_PATH: eventFile(event),
                });
                expect(result.status).toBe(1);
                refused(result.output, 'lost-pkg@1.0.1');
            }
        });
    });
});
