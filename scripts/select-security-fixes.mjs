#!/usr/bin/env node
/**
 * Security fix selection for the cutoff resolve in `deps:relock`.
 *
 * The cutoff resolve (`npm install --package-lock-only --before=<window>`)
 * never selects a version published inside the quarantine window, so a security
 * fix published this week loses to the vulnerable version it fixes. This step
 * runs right after that resolve and moves a vulnerable package to its fix when
 * the dependency age gate itself would admit the fix:
 *
 * 1. The cutoff lockfile is copied to `--base-lockfile`. The gate later reads it
 *    as the base, so the version a fix replaces is the one the window alone
 *    selected.
 * 2. One OSV batch query asks which resolved third-party versions from the public
 *    npm origin have advisories. With none, nothing else is asked.
 * 3. For each such package, the young versions above the resolved one are tried in
 *    semver order. A version is proposed only when the gate's own
 *    `judgeYoungEntry` accepts it as a fix for the resolved version.
 * 4. Npm moves the package with `npm update <name> --before=<its publish time>`,
 *    so npm's own range resolution picks the version and no manifest changes.
 *    The result stands only when npm selected the proposed version and the
 *    unchanged gate passes on the whole lockfile against the base. Otherwise
 *    npm's previous lockfile is put back and the next version is tried.
 *
 * Any failure of the advisory source, npm or the gate leaves the cutoff resolve
 * in place and says so. Nothing young is ever kept without the gate passing.
 *
 * The settings are the gate's environment forms
 * (`EZCLASSIFY_DEPENDENCY_AGE_*`).
 *
 * Usage: node scripts/select-security-fixes.mjs --base-lockfile=PATH
 *
 * @module
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    OVERALL_TIMEOUT_MS,
    collectThirdPartyPackages,
    fetchJson,
    judgeYoungEntry,
    lockVersions,
    resolveAdvisoryApi,
    resolveDefaultRegistry,
    resolveFirstPartyRegistries,
    resolveLockfilePath,
    resolveQuarantineDays,
} from './check-dependency-age.mjs';
import { compareSemver, parseSemver } from './semver.mjs';

const gate = resolve(
    dirname(fileURLToPath(import.meta.url)),
    'check-dependency-age.mjs',
);

const MILLISECONDS_PER_DAY = 86_400_000;

/** Queries in one OSV batch request; OSV accepts up to 1000. */
const BATCH_SIZE = 1000;

/** Npm and gate runs proposed for one package before its cutoff version stands. */
const MAX_ATTEMPTS_PER_PACKAGE = 3;

/** How long one npm update or one gate run may take. */
const CHILD_TIMEOUT_MS = 10 * 60_000;

const log = (message) => console.log(`Security fix selection: ${message}`);

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseArguments(argv) {
    let baseLockfile = null;
    for (const argument of argv) {
        const match = /^--base-lockfile=(.+)$/.exec(argument);
        if (!match) {
            throw new Error(
                `Unrecognized argument "${argument}". Usage: select-security-fixes.mjs --base-lockfile=PATH`,
            );
        }
        baseLockfile = resolve(match[1]);
    }
    if (baseLockfile === null) {
        throw new Error('select-security-fixes.mjs needs --base-lockfile=PATH');
    }
    return { baseLockfile };
}

/**
 * Names of the given `{ name, version }` entries that OSV has at least one
 * advisory for, from batch queries. A result that is not the documented shape
 * throws. A result with another page counts as advised; the gate's judgment
 * reads every page before anything is admitted.
 */
async function findAdvised(entries, advisoryApi, deadline) {
    const advised = new Set();
    for (let start = 0; start < entries.length; start += BATCH_SIZE) {
        const chunk = entries.slice(start, start + BATCH_SIZE);
        const document = await fetchJson(
            `${advisoryApi}/v1/querybatch`,
            `advisories for ${chunk.length} resolved package(s)`,
            deadline,
            {
                queries: chunk.map(({ name, version }) => ({
                    version,
                    package: { name, ecosystem: 'npm' },
                })),
            },
        );
        if (
            !isPlainObject(document) ||
            !Array.isArray(document.results) ||
            document.results.length !== chunk.length
        ) {
            throw new Error(
                `${advisoryApi} sent a malformed batch answer: expected ${chunk.length} results`,
            );
        }
        document.results.forEach((result, index) => {
            if (
                !isPlainObject(result) ||
                (result.vulns !== undefined && !Array.isArray(result.vulns))
            ) {
                throw new Error(
                    `${advisoryApi} sent a malformed batch result for ${chunk[index].name}@${chunk[index].version}`,
                );
            }
            if (
                (result.vulns?.length ?? 0) > 0 ||
                result.next_page_token !== undefined
            ) {
                advised.add(chunk[index].name);
            }
        });
    }
    return advised;
}

/**
 * Young, non-prerelease versions of a packument above the lowest resolved
 * version, in semver order, each with its publish time and integrity.
 */
function youngerVersions(packument, resolvedVersions, cutoff) {
    if (
        !isPlainObject(packument?.versions) ||
        !isPlainObject(packument?.time)
    ) {
        return [];
    }
    const floor = resolvedVersions.map(parseSemver).sort(compareSemver)[0];
    const found = [];
    for (const [version, manifest] of Object.entries(packument.versions)) {
        const parsed = parseSemver(version);
        const published = Date.parse(packument.time[version]);
        if (parsed === null || parsed.prerelease !== null) continue;
        if (Number.isNaN(published) || published <= cutoff) continue;
        if (compareSemver(parsed, floor) <= 0) continue;
        found.push({
            version,
            parsed,
            published: packument.time[version],
            integrity: manifest?.dist?.integrity,
        });
    }
    return found.sort((a, b) => compareSemver(a.parsed, b.parsed));
}

/** Run a command, returning its status and combined output. */
function runChild(command, args) {
    const result = spawnSync(command, args, {
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
    });
    return {
        ok: result.status === 0,
        output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`.trim(),
    };
}

/**
 * Move `name` to `candidate` with npm and keep the result only when npm
 * selected that version and the gate passes. Returns true when kept.
 */
function tryFix(name, candidate, lockfilePath, baseLockfile, readCurrent) {
    const before = readFileSync(lockfilePath, 'utf8');
    const putBack = (why) => {
        writeFileSync(lockfilePath, before);
        log(`${name}@${candidate.version} not taken: ${why}`);
        return false;
    };
    const update = runChild('npm', [
        'update',
        name,
        '--package-lock-only',
        '--include=optional',
        '--ignore-scripts',
        `--before=${candidate.published}`,
    ]);
    if (!update.ok) return putBack(`npm update failed: ${update.output}`);
    if (!readCurrent().get(name)?.has(candidate.version)) {
        return putBack("the dependents' ranges do not select it");
    }
    const check = runChild(process.execPath, [
        gate,
        `--lockfile=${lockfilePath}`,
        `--base-lockfile=${baseLockfile}`,
    ]);
    if (!check.ok) {
        return putBack(
            `the dependency age gate refused the result:\n${check.output}`,
        );
    }
    return true;
}

async function main() {
    const { baseLockfile } = parseArguments(process.argv.slice(2));
    const lockfilePath = resolveLockfilePath({});
    const lockText = readFileSync(lockfilePath, 'utf8');
    mkdirSync(dirname(baseLockfile), { recursive: true });
    writeFileSync(baseLockfile, lockText);

    const days = resolveQuarantineDays({});
    const registry = resolveDefaultRegistry({});
    const publicOrigin = new URL(registry).origin;
    const firstPartyRegistries = resolveFirstPartyRegistries({});
    const advisoryApi = resolveAdvisoryApi({});
    if (days === 0) return;

    const unique = new Map();
    for (const entry of collectThirdPartyPackages(
        JSON.parse(lockText),
        registry,
        firstPartyRegistries,
    )) {
        if (entry.registry !== publicOrigin) continue;
        if (parseSemver(entry.version) === null) continue;
        unique.set(`${entry.name}@${entry.version}`, entry);
    }
    if (unique.size === 0) return;

    // One bound over every advisory and registry request of the run, so a slow
    // source cannot stall the resolve. The cutoff resolve stands when it passes.
    const deadline = AbortSignal.timeout(OVERALL_TIMEOUT_MS);
    const why = (cause) =>
        deadline.aborted
            ? `the run passed its ${OVERALL_TIMEOUT_MS} ms time bound`
            : cause instanceof Error
              ? cause.message
              : String(cause);
    let advised;
    try {
        advised = await findAdvised(
            [...unique.values()],
            advisoryApi,
            deadline,
        );
    } catch (cause) {
        log(
            `the advisory source could not be read (${why(cause)}); the cutoff resolve stands.`,
        );
        return;
    }
    if (advised.size === 0) {
        log(
            `no advisory affects the ${unique.size} resolved package version(s).`,
        );
        return;
    }

    const base = lockVersions(lockText, registry, firstPartyRegistries);
    const readCurrent = () =>
        lockVersions(
            readFileSync(lockfilePath, 'utf8'),
            registry,
            firstPartyRegistries,
        );
    const cutoff = Date.now() - days * MILLISECONDS_PER_DAY;
    for (const name of [...advised].sort()) {
        const resolvedVersions = [...(base.get(name)?.keys() ?? [])];
        const label = `${name}@${resolvedVersions.join(', ')}`;
        let packument;
        try {
            packument = await fetchJson(
                `${registry}/${name.replace('/', '%2f')}`,
                `the versions of ${name}`,
                deadline,
            );
        } catch (cause) {
            log(
                `${label} has an advisory and the registry could not list newer versions (${why(cause)}); it stays.`,
            );
            continue;
        }
        let attempts = 0;
        let settled = false;
        for (const candidate of youngerVersions(
            packument,
            resolvedVersions,
            cutoff,
        )) {
            if (attempts >= MAX_ATTEMPTS_PER_PACKAGE) break;
            if (typeof candidate.integrity !== 'string') continue;
            const current = new Map(base);
            current.set(
                name,
                new Map([
                    [
                        candidate.version,
                        [{ id: candidate.integrity, registry: publicOrigin }],
                    ],
                ]),
            );
            const verdict = await judgeYoungEntry(
                {
                    name,
                    version: candidate.version,
                    registry: publicOrigin,
                    integrity: candidate.integrity,
                },
                { current, base, baseJudged: false },
                advisoryApi,
                deadline,
                publicOrigin,
            );
            if (verdict?.reason !== undefined) {
                log(
                    `${label}: the advisory source could not confirm a fix (${verdict.reason}); it stays.`,
                );
                settled = true;
                break;
            }
            if (!verdict?.fixes) continue;
            attempts += 1;
            if (
                tryFix(name, candidate, lockfilePath, baseLockfile, readCurrent)
            ) {
                log(
                    `${name}@${candidate.version} replaces ${resolvedVersions.join(', ')}; ${[...verdict.fixes].map(([id, fixed]) => `${id} fixed in ${fixed}`).join(', ')}.`,
                );
                settled = true;
                break;
            }
        }
        if (!settled) {
            log(
                `${label} has an advisory and no version inside the window is an admitted fix; it stays.`,
            );
        }
    }
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
