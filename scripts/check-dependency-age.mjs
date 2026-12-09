#!/usr/bin/env node
/**
 * Dependency quarantine gate.
 *
 * Refuses third-party packages that were published inside a quarantine window,
 * so a freshly compromised release has to sit on the registry for a while
 * before it can enter this repository's dependency tree.
 *
 * This is deliberately NOT npm's `min-release-age` setting. That setting is
 * tree-wide with no way to exempt a scope, so putting it in a committed
 * `.npmrc` also quarantines our own first-party packages: a package published
 * minutes ago fails to install with ETARGET, which breaks the ordinary
 * cross-repository loop of publishing a library and refreshing its consumer.
 * The window belongs on third-party intake only, so the check lives here where
 * it can tell the two apart.
 *
 * Reads the lockfile rather than the manifests: the lockfile names the exact
 * versions that would be installed, including transitive ones, which is the set
 * that actually matters.
 *
 * The gate judges what a change brings into the tree. An npm artifact is its
 * name, version, registry origin and integrity together; two records that
 * differ in any of them are two artifacts, each checked.
 *
 * A package inside the window that the base lockfile already holds as the same
 * artifact is not entering in this change and is admitted without a query.
 * Without a readable base this admits nothing.
 *
 * A package inside the window is otherwise admitted as a security fix, and only
 * on affirmative evidence. Only packages from the public npm origin (the origin
 * of `--registry`, default https://registry.npmjs.org) qualify; a package from
 * another origin keeps the ordinary window and OSV is not asked about it. The
 * `@ezclassify` first-party allowlist does not declare a mirror. The replaced
 * versions are those the same lockfile held on the base from the candidate's
 * registry and no longer holds. OSV is asked about each replaced version; a
 * record without `affected` is completed from its detail record. Withdrawn
 * records are dropped.
 *
 * Every advisory with an `affected` entry that names exactly this package and
 * ecosystem and contains a replaced version must be closed by the `fixed` event
 * of the interval containing that version, with the candidate (semver
 * precedence) at or above it and outside every range and `versions` list of
 * every entry for this package. `versions` values are compared as semantic
 * versions, so build metadata does not distinguish them. Entries with no
 * `package`, or for another package or ecosystem, are ignored, and a range of a
 * type other than SEMVER or ECOSYSTEM, such as GIT, is skipped as no evidence.
 * The advisory is otherwise unresolved and the package keeps the ordinary
 * window when an entry for this package has an open interval, `last_affected`,
 * `limit`, an event or `versions` value that is not semver, or no range of a
 * supported type and no `versions` list (GIT only); or when a `versions` list
 * is the only evidence that the replaced version is affected. A GIT-only entry
 * whose `versions` list omits the replaced version does not apply. A missing
 * candidate integrity or a candidate that is not semver also keeps the window.
 * The candidate's own OSV query must return no active advisory. A malformed or
 * unreachable advisory source (wrong envelope, bad continuation token, too many
 * pages) refuses with "could not confirm a security fix". Each admission line
 * names the advisory ids with the fixed version that covers the candidate. OSV
 * is asked only about packages that are inside the window.
 *
 * The base is `--base-ref` (read through its merge base with HEAD), the env
 * `EZCLASSIFY_DEPENDENCY_AGE_BASE_REF` or `BASE_SHA`. Without one, the CI event
 * file at `GITHUB_EVENT_PATH` names an immutable commit:
 * `pull_request.base.sha` or, for a push, `before`. That exact commit is read,
 * fetched from origin by SHA when the clone lacks it; if it cannot be read,
 * nothing is admitted early.
 *
 * `--base-lockfile` names a lockfile on disk as the base instead, and replaces
 * any ref. `deps:relock` passes the lockfile its cutoff resolve wrote (see
 * `select-security-fixes.mjs`), so a repository without a committed lockfile
 * still has a replaced version to judge a fix against. A base from a file was
 * never judged by this gate, so it supplies replaced versions only: holding the
 * same artifact admits nothing. A file that cannot be read admits nothing
 * early.
 *
 * Usage:
 *
 *     node scripts/check-dependency-age.mjs [--days=N] [--lockfile=PATH] [--registry=URL]
 *     [--first-party-registry=URL,URL,...] [--base-ref=REF] [--base-lockfile=PATH]
 *     [--advisory-api=URL]
 *
 * Each flag also has an environment form, which is what the tests use:
 * `EZCLASSIFY_DEPENDENCY_AGE_DAYS`, `EZCLASSIFY_DEPENDENCY_AGE_LOCKFILE`,
 * `EZCLASSIFY_DEPENDENCY_AGE_REGISTRY` (the registry asked about an entry whose
 * lockfile record carries no `resolved` URL), and
 * `EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES` (comma-separated origins
 * trusted to serve `@ezclassify/*`; see `resolveFirstPartyRegistries`),
 * `EZCLASSIFY_DEPENDENCY_AGE_BASE_REF` (the pull request's base commit),
 * `EZCLASSIFY_DEPENDENCY_AGE_BASE_LOCKFILE` (a base lockfile on disk), and
 * `EZCLASSIFY_DEPENDENCY_AGE_ADVISORY_API` (the OSV endpoint).
 *
 * @module
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareSemver, parseSemver } from './semver.mjs';

/**
 * Default quarantine window. A week is long enough that a malicious release has
 * usually been reported and unpublished, and short enough that ordinary
 * upgrades are not held up for a sprint.
 */
const DEFAULT_QUARANTINE_DAYS = 7;

/**
 * Package-name prefix owned by this project. An entry with this prefix is
 * exempt from the window only when it is also served by a registry this project
 * trusts with that scope (see `resolveFirstPartyRegistries` and
 * `collectThirdPartyPackages`). The prefix alone is not enough: a same-named
 * package served by any other registry is still checked.
 */
const FIRST_PARTY_PREFIX = '@ezclassify/';

/**
 * Registries known to be first-party regardless of local `npm config`, kept in
 * addition to whatever `@ezclassify:registry` currently resolves to.
 */
const KNOWN_FIRST_PARTY_REGISTRIES = ['https://npm.pkg.github.com'];

const MILLISECONDS_PER_DAY = 86_400_000;

/** The OSV API, which answers which advisories affect one exact version. */
const DEFAULT_ADVISORY_API = 'https://api.osv.dev';

/** OSV's name for the npm ecosystem. */
const OSV_ECOSYSTEM = 'npm';

/**
 * Pages of advisories read for one version before the answer is called
 * malformed.
 */
const MAX_ADVISORY_PAGES = 10;

/**
 * How long one publish-date request may take. A required check must fail on a
 * registry that accepts the connection and never answers, not hang the job.
 */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Upper bound on the whole run. Anything not checked when it passes is reported
 * as unconfirmed and fails the gate.
 * `EZCLASSIFY_DEPENDENCY_AGE_OVERALL_TIMEOUT_MS` shortens it for tests.
 */
export const OVERALL_TIMEOUT_MS = resolveOverallTimeout();

function resolveOverallTimeout() {
    const raw = process.env.EZCLASSIFY_DEPENDENCY_AGE_OVERALL_TIMEOUT_MS;
    if (raw === undefined) return 5 * 60_000;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
        throw new Error(
            `EZCLASSIFY_DEPENDENCY_AGE_OVERALL_TIMEOUT_MS must be a positive integer, got "${raw}".`,
        );
    }
    return value;
}

/**
 * Registry consulted for a third-party entry whose lockfile record carries no
 * `resolved` URL, which is common when the lockfile was written with
 * `--package-lock-only`.
 */
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/**
 * The one recognized env var name for the first-party registry allowlist. An
 * unrecognized near-miss is rejected rather than ignored, so a typo cannot
 * quietly disable the override. See `rejectUnrecognizedTrustEnvVars`.
 */
const FIRST_PARTY_REGISTRIES_ENV_VAR =
    'EZCLASSIFY_DEPENDENCY_AGE_FIRST_PARTY_REGISTRIES';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Fail loudly on an `EZCLASSIFY_*` env var that looks like it was meant to name
 * the first-party registry allowlist but does not match the one recognized
 * name. A near-miss (wrong pluralization, "TRUST" instead of "FIRST_PARTY", a
 * name copied from elsewhere) must not silently fall back to defaults, or the
 * control goes quietly unenforced.
 */
function rejectUnrecognizedTrustEnvVars() {
    const trustNamePattern = /^EZCLASSIFY_.*(FIRST_PARTY|TRUST).*REGISTR/i;
    for (const key of Object.keys(process.env)) {
        if (key === FIRST_PARTY_REGISTRIES_ENV_VAR) continue;
        if (trustNamePattern.test(key)) {
            throw new Error(
                `Unrecognized environment variable "${key}" looks like it was meant to configure the first-party registry allowlist. ` +
                    `The recognized name is ${FIRST_PARTY_REGISTRIES_ENV_VAR}; rename it or unset "${key}".`,
            );
        }
    }
}

function parseArguments(argv) {
    const options = {};
    for (const argument of argv) {
        const match =
            /^--(days|lockfile|registry|first-party-registry|base-ref|base-lockfile|advisory-api)=(.+)$/.exec(
                argument,
            );
        if (!match) {
            throw new Error(
                `Unrecognized argument "${argument}". Usage: check-dependency-age.mjs [--days=N] [--lockfile=PATH] [--registry=URL] [--first-party-registry=URL,URL,...] [--base-ref=REF] [--base-lockfile=PATH] [--advisory-api=URL]`,
            );
        }
        options[match[1]] = match[2];
    }
    return options;
}

export function resolveQuarantineDays(options) {
    const raw =
        options.days ??
        process.env['EZCLASSIFY_DEPENDENCY_AGE_DAYS'] ??
        String(DEFAULT_QUARANTINE_DAYS);
    const days = Number(raw);
    if (!Number.isFinite(days) || days < 0) {
        throw new Error(
            `Quarantine window must be a non-negative number of days, got "${raw}".`,
        );
    }
    return days;
}

export function resolveLockfilePath(options) {
    const raw =
        options.lockfile ??
        process.env['EZCLASSIFY_DEPENDENCY_AGE_LOCKFILE'] ??
        resolve(repositoryRoot, 'package-lock.json');
    return resolve(raw);
}

export function resolveDefaultRegistry(options) {
    const raw =
        options.registry ??
        process.env['EZCLASSIFY_DEPENDENCY_AGE_REGISTRY'] ??
        DEFAULT_REGISTRY;
    return raw.replace(/\/+$/, '');
}

export function resolveAdvisoryApi(options) {
    const raw =
        options['advisory-api'] ??
        process.env['EZCLASSIFY_DEPENDENCY_AGE_ADVISORY_API'] ??
        DEFAULT_ADVISORY_API;
    return raw.replace(/\/+$/, '');
}

/**
 * Registries trusted to serve `@ezclassify/*`, as a set of origins, the one npm
 * is configured with first.
 *
 * Seeded from whatever `@ezclassify:registry` currently resolves to in npm
 * config plus `KNOWN_FIRST_PARTY_REGISTRIES`. Tests override this with the
 * env/flag form so they never depend on the host's npm config or spawn a
 * subprocess.
 *
 * Public npm is a valid first-party origin when npm resolves the scope there.
 * An explicit allowlist still replaces npm configuration, and matching the
 * package name alone never exempts a different resolved origin.
 */
export function resolveFirstPartyRegistries(options) {
    const raw =
        options['first-party-registry'] ??
        process.env[FIRST_PARTY_REGISTRIES_ENV_VAR];
    const candidates = raw
        ? raw
              .split(',')
              .map((entry) => entry.trim())
              .filter(Boolean)
        : [
              readConfiguredFirstPartyRegistry(),
              ...KNOWN_FIRST_PARTY_REGISTRIES,
          ].filter((entry) => typeof entry === 'string');
    const origins = new Set();
    for (const candidate of candidates) {
        const origin = registryOf(candidate, null);
        if (origin === null) continue;
        origins.add(origin);
    }
    return origins;
}

/**
 * Follow npm's scope registry, falling back to its general registry when the
 * scope has no override. An unavailable npm config lookup leaves only the
 * explicitly known first-party origins.
 */
function readConfiguredFirstPartyRegistry() {
    try {
        for (const key of ['@ezclassify:registry', 'registry']) {
            const value = execFileSync('npm', ['config', 'get', key], {
                encoding: 'utf8',
            }).trim();
            if (value && value !== 'undefined' && value !== 'null')
                return value;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Collect the registry packages a lockfile would install that are not
 * first-party, keyed by name, version, registry origin and integrity, so a
 * package pinned at two versions, or one version served as two different
 * artifacts, is checked at each.
 *
 * Skips the root entry, workspace packages and links, and git or file
 * dependencies. `resolved` is consulted only for the registry origin, never as
 * a filter: a lockfile written with `--package-lock-only` omits it on many
 * entries, and skipping those would drop them from the check.
 *
 * A first-party entry is exempt only when it is served by a trusted first-party
 * registry. `deps:relock` strips `resolved` from every first-party entry, so an
 * `@ezclassify/*` entry with no origin is taken to come from the first trusted
 * registry, the one npm resolves the scope through, and is exempt without a
 * request. An `@ezclassify/*` entry whose `resolved` names any other origin is
 * held to the window like any third-party package. When no trusted registry is
 * known, the fallback is the third-party registry, which must still match a
 * trusted first-party origin for the entry to be exempted.
 */
export function collectThirdPartyPackages(
    lockfile,
    defaultRegistry,
    firstPartyRegistries,
) {
    const entries = new Map();
    const firstPartyFallbackRegistry =
        [...firstPartyRegistries][0] ?? defaultRegistry;
    for (const [path, entry] of Object.entries(lockfile.packages ?? {})) {
        // The root entry, workspace packages (no `node_modules/` segment) and
        // links all describe local code.
        if (path === '' || entry.link === true) continue;
        if (!path.includes('node_modules/')) continue;
        if (typeof entry.version !== 'string') continue;
        const name = entry.name ?? nameFromLockfilePath(path);
        if (!name) continue;
        const isFirstPartyName = name.startsWith(FIRST_PARTY_PREFIX);
        const registry = registryOf(
            entry.resolved,
            isFirstPartyName ? firstPartyFallbackRegistry : defaultRegistry,
        );
        // A git, file, or link dependency has no registry to ask.
        if (registry === null) continue;
        if (isFirstPartyName && firstPartyRegistries.has(registry)) continue;
        entries.set(
            `${name}@${entry.version} ${registry} ${entry.integrity ?? ''}`,
            {
                name,
                version: entry.version,
                registry,
                integrity: entry.integrity,
            },
        );
    }
    return [...entries.values()];
}

/**
 * Registry origin for a lockfile entry: the origin of its `resolved` tarball
 * when present, otherwise the configured default. Returns null for a non-http
 * source, which has no registry to query.
 */
function registryOf(resolved, defaultRegistry) {
    if (typeof resolved !== 'string') return defaultRegistry;
    let url;
    try {
        url = new URL(resolved);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
}

/**
 * Recover a package name from a lockfile path such as
 * `node_modules/a/node_modules/@scope/b`. The last `node_modules/` segment
 * wins, so a nested copy reports its own name rather than its parent's.
 */
function nameFromLockfilePath(path) {
    const marker = 'node_modules/';
    const index = path.lastIndexOf(marker);
    if (index < 0) return null;
    return path.slice(index + marker.length);
}

/**
 * Fetch a package's publish times from its registry.
 *
 * Asks for the full packument: the abbreviated install document npm normally
 * uses omits per-version timestamps, which are the whole point here.
 */
async function fetchPublishTimes(registry, name, deadline) {
    const url = `${registry}/${name.replace('/', '%2f')}`;
    let response;
    try {
        response = await fetch(url, {
            headers: { accept: 'application/json' },
            signal: AbortSignal.any([
                AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                deadline,
            ]),
        });
    } catch (cause) {
        throw new Error(
            `Could not reach ${registry} to check the publish date of ${name}: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
        );
    }
    if (!response.ok) {
        throw new Error(
            `${registry} answered ${response.status} for ${name}; cannot confirm its publish date.`,
        );
    }
    const document = await response.json();
    const times = document?.time;
    if (!times || typeof times !== 'object') {
        throw new Error(
            `${registry} returned no publish times for ${name}; cannot confirm the quarantine window.`,
        );
    }
    return times;
}

/**
 * One JSON request (POST when `body` is given) with the per-request timeout and
 * the run's overall bound. Any failure is thrown with a message that names what
 * was being asked.
 */
export async function fetchJson(url, what, deadline, body) {
    let response;
    try {
        response = await fetch(url, {
            ...(body === undefined
                ? {}
                : { method: 'POST', body: JSON.stringify(body) }),
            headers: {
                accept: 'application/json',
                ...(body === undefined
                    ? {}
                    : { 'content-type': 'application/json' }),
            },
            signal: AbortSignal.any([
                AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                deadline,
            ]),
        });
    } catch (cause) {
        throw new Error(
            `could not reach ${url} for ${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
        );
    }
    if (!response.ok) {
        throw new Error(`${url} answered ${response.status} for ${what}`);
    }
    try {
        return await response.json();
    } catch {
        throw new Error(`${url} sent an unreadable answer for ${what}`);
    }
}

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `affected`, when present, is a list of objects. */
function validateAffected(record, malformed) {
    if (
        record.affected !== undefined &&
        (!Array.isArray(record.affected) ||
            !record.affected.every(isPlainObject))
    ) {
        throw malformed(`${record.id} has a malformed affected list`);
    }
}

/** True for a withdrawn record; a `withdrawn` that is not a string is malformed. */
function isWithdrawn(record, malformed) {
    if (record.withdrawn === undefined) return false;
    if (typeof record.withdrawn !== 'string') {
        throw malformed(`${record.id} has a malformed withdrawn time`);
    }
    return true;
}

/** One full record from `GET /v1/vulns/{id}`. */
async function fetchAdvisoryRecord(advisoryApi, id, deadline) {
    const record = await fetchJson(
        `${advisoryApi}/v1/vulns/${encodeURIComponent(id)}`,
        `advisory ${id}`,
        deadline,
    );
    if (!isPlainObject(record) || record.id !== id) {
        throw new Error(
            `${advisoryApi} sent a malformed record for advisory ${id}`,
        );
    }
    return record;
}

/**
 * The non-withdrawn OSV advisories recorded against one exact version, paged to
 * the end. An answer that is not the documented shape throws, so a broken
 * source can never read as "no advisories". A record with no `affected` list is
 * replaced by its `GET /v1/vulns/{id}` record when `complete` is set; that
 * record needs the requested id, an `affected` list and its own withdrawal
 * status.
 */
async function fetchAdvisories(advisoryApi, name, version, deadline, complete) {
    const what = `advisories for ${name}@${version}`;
    const malformed = (detail) =>
        new Error(
            `${advisoryApi} sent a malformed answer for ${what}: ${detail}`,
        );
    const records = [];
    let pageToken;
    for (let page = 0; page < MAX_ADVISORY_PAGES; page += 1) {
        const document = await fetchJson(
            `${advisoryApi}/v1/query`,
            what,
            deadline,
            {
                version,
                package: { name, ecosystem: OSV_ECOSYSTEM },
                ...(pageToken === undefined ? {} : { page_token: pageToken }),
            },
        );
        if (!isPlainObject(document)) {
            throw malformed('the body is not an object');
        }
        if (document.vulns !== undefined && !Array.isArray(document.vulns)) {
            throw malformed('vulns is not an array');
        }
        for (const vuln of document.vulns ?? []) {
            if (
                !isPlainObject(vuln) ||
                typeof vuln.id !== 'string' ||
                vuln.id === ''
            ) {
                throw malformed('an advisory has no string id');
            }
            records.push(vuln);
        }
        const token = document.next_page_token;
        if (token === undefined) {
            const active = [];
            for (const record of records) {
                if (isWithdrawn(record, malformed)) continue;
                validateAffected(record, malformed);
                if (record.affected !== undefined || !complete) {
                    active.push(record);
                    continue;
                }
                // The detailed record is validated as strictly as a query
                // record and its own withdrawal status decides.
                const detail = await fetchAdvisoryRecord(
                    advisoryApi,
                    record.id,
                    deadline,
                );
                if (detail.affected === undefined) {
                    throw malformed(`${record.id} has no affected list`);
                }
                validateAffected(detail, malformed);
                if (!isWithdrawn(detail, malformed)) active.push(detail);
            }
            return active;
        }
        if (typeof token !== 'string' || token === '') {
            throw malformed('next_page_token is not a non-empty string');
        }
        pageToken = token;
    }
    throw new Error(
        `${advisoryApi} sent more than ${MAX_ADVISORY_PAGES} pages for ${what}, so the list is incomplete`,
    );
}

/**
 * What one complete advisory record says about a replaced version and a
 * candidate that replaces it, for the package `name`.
 *
 * Only `affected` entries that name exactly this package and ecosystem count.
 * Returns
 *
 * - `{ kind: 'unproven' }` when the record cannot be settled: a matching entry
 *   has a SEMVER or ECOSYSTEM range this gate cannot evaluate (`last_affected`,
 *   `limit`, a version that is not semver, no `introduced` event, a malformed
 *   shape), a matching entry affects the candidate by range or `versions` list,
 *   or the replaced version is affected without a `fixed` event that closes its
 *   own interval and sits at or below the candidate;
 * - `{ kind: 'unrelated' }` when every matching entry evaluates and none contains
 *   the replaced version;
 * - `{ kind: 'fixed', fixed }` otherwise, `fixed` being the greatest closing
 *   `fixed` version of the intervals that contain the replaced version.
 *
 * A fix closing a different interval proves a different transition and is not
 * credited. A `versions` list can show the replaced version affected but gives
 * no fix; a list that does not name the replaced version means a GIT-only entry
 * does not apply. A GIT range beside a SEMVER or ECOSYSTEM range in one entry
 * is skipped.
 */
function judgeAdvisory(record, name, replacedText, candidateText) {
    const replaced = parseSemver(replacedText);
    const candidate = parseSemver(candidateText);
    let related = false;
    let closing = null;
    for (const affected of record.affected ?? []) {
        const pkg = affected.package;
        if (
            !isPlainObject(pkg) ||
            pkg.name !== name ||
            pkg.ecosystem !== OSV_ECOSYSTEM
        ) {
            continue;
        }
        if (
            affected.versions !== undefined &&
            !Array.isArray(affected.versions)
        ) {
            return { kind: 'unproven' };
        }
        if (affected.ranges !== undefined && !Array.isArray(affected.ranges)) {
            return { kind: 'unproven' };
        }
        // `versions` values are compared as semantic versions, so build
        // metadata does not distinguish them; a value that is not semver cannot
        // be compared and leaves the advisory unresolved.
        const listed = [];
        for (const text of affected.versions ?? []) {
            const version = parseSemver(text);
            if (version === null) return { kind: 'unproven' };
            listed.push(version);
        }
        const isListed = (version) =>
            listed.some((item) => compareSemver(item, version) === 0);
        if (isListed(candidate)) return { kind: 'unproven' };
        let contains = isListed(replaced);
        let fixedFromRange = true;
        let intervals = false;
        let evaluated = false;
        for (const range of affected.ranges ?? []) {
            if (!isPlainObject(range)) return { kind: 'unproven' };
            if (range.type !== 'SEMVER' && range.type !== 'ECOSYSTEM') continue;
            evaluated = true;
            const events = parseRangeEvents(range.events);
            if (events === null) return { kind: 'unproven' };
            if (affectedByEvents(events, candidate)) {
                return { kind: 'unproven' };
            }
            if (!affectedByEvents(events, replaced)) continue;
            contains = true;
            intervals = true;
            const end = intervalEnd(events, replaced);
            if (
                end === null ||
                end.kind !== 'fixed' ||
                compareEvent(end.version, candidate) > 0
            ) {
                fixedFromRange = false;
            } else if (
                closing === null ||
                compareEvent(end.version, closing.version) > 0
            ) {
                closing = end;
            }
        }
        // An entry for this package with no range this gate can evaluate (GIT
        // only) is settled by its `versions` list, or is unresolved without one.
        if (!evaluated && affected.versions === undefined) {
            return { kind: 'unproven' };
        }
        if (!contains) continue;
        related = true;
        // A version list alone, or an interval that is open or closes late, is no fix.
        if (!intervals || !fixedFromRange) return { kind: 'unproven' };
    }
    if (!related) return { kind: 'unrelated' };
    return { kind: 'fixed', fixed: closing.text };
}

/**
 * The event that closes the interval of `events` containing `version`: the
 * first event past it in OSV's order. Null when nothing follows.
 */
function intervalEnd(events, version) {
    return (
        orderEvents(events).find(
            (event) => compareEvent(event.version, version) > 0,
        ) ?? null
    );
}

function orderEvents(events) {
    return [...events].sort(
        (a, b) =>
            compareEvent(a.version, b.version) ||
            (a.kind === 'fixed') - (b.kind === 'fixed'),
    );
}

/**
 * Events of a SEMVER or ECOSYSTEM range as `{ kind, version, text }`, `version`
 * being the string "ZERO" for `introduced: "0"`, or null when the range gives
 * no usable evidence (a shape that is not a list of single-key `introduced` and
 * `fixed` events, `last_affected`, `limit`, a version that is not semver, or no
 * `introduced` event).
 */
function parseRangeEvents(events) {
    if (!Array.isArray(events)) return null;
    const parsed = [];
    for (const event of events) {
        if (!isPlainObject(event)) return null;
        const keys = Object.keys(event);
        if (
            keys.length !== 1 ||
            (keys[0] !== 'introduced' && keys[0] !== 'fixed')
        ) {
            return null;
        }
        const kind = keys[0];
        const text = event[kind];
        if (kind === 'introduced' && text === '0') {
            parsed.push({ kind, version: 'ZERO', text });
            continue;
        }
        const version = parseSemver(text);
        if (version === null) return null;
        parsed.push({ kind, version, text });
    }
    return parsed.some((event) => event.kind === 'introduced') ? parsed : null;
}

function compareEvent(a, b) {
    if (a === 'ZERO' || b === 'ZERO') {
        return (a === 'ZERO' ? 0 : 1) - (b === 'ZERO' ? 0 : 1);
    }
    return compareSemver(a, b);
}

/** OSV's range evaluation: affected from an `introduced`, clear from a `fixed`. */
function affectedByEvents(events, version) {
    let affected = false;
    for (const event of orderEvents(events)) {
        if (compareEvent(event.version, version) > 0) break;
        affected = event.kind === 'introduced';
    }
    return affected;
}

/** One git command in `directory`; throws when git fails. */
function git(directory, ...args) {
    return execFileSync('git', ['-C', directory, ...args], {
        encoding: 'utf8',
        timeout: REQUEST_TIMEOUT_MS,
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
    });
}

/**
 * The base the run compares against, as `{ commit, exact }`, or null when none
 * is named. An explicit ref (flag, env, `BASE_SHA`) is read through its merge
 * base with HEAD. Otherwise the CI event file names an immutable commit:
 * `pull_request.base.sha` for a pull request, `before` for a push. That commit
 * is used exactly, never the moving tip of the base branch.
 */
function resolveBase(options) {
    const explicit =
        options['base-ref'] ||
        process.env['EZCLASSIFY_DEPENDENCY_AGE_BASE_REF'] ||
        process.env['BASE_SHA'];
    if (explicit) return { commit: explicit, exact: false };
    const eventPath = process.env['GITHUB_EVENT_PATH'];
    if (!eventPath) return null;
    let event;
    try {
        event = JSON.parse(readFileSync(eventPath, 'utf8'));
    } catch {
        return null;
    }
    const candidate = isPlainObject(event?.pull_request)
        ? event.pull_request.base?.sha
        : event?.before;
    if (
        typeof candidate !== 'string' ||
        !/^[0-9a-f]{40}$/.test(candidate) ||
        /^0+$/.test(candidate)
    ) {
        return null;
    }
    return { commit: candidate, exact: true };
}

/**
 * A base lockfile named on disk, or null with the reason reported when it
 * cannot be read.
 */
function readBaseLockfileFile(path) {
    try {
        return readFileSync(resolve(path), 'utf8');
    } catch {
        console.error(
            `Dependency quarantine: the base lockfile ${path} could not be read, so nothing is admitted early.`,
        );
        return null;
    }
}

/**
 * The lockfile as it was on the base, or null. An exact commit that is not in
 * the clone is fetched from origin by its SHA; if it still cannot be read, the
 * run has no base and admits nothing.
 */
function readBaseLockfile(lockfilePath, base) {
    if (base === null) return null;
    const directory = dirname(lockfilePath);
    try {
        let commit = base.commit;
        if (base.exact) {
            try {
                git(directory, 'cat-file', '-e', `${commit}^{commit}`);
            } catch {
                git(
                    directory,
                    'fetch',
                    '--no-tags',
                    '--depth=1',
                    'origin',
                    commit,
                );
                git(directory, 'cat-file', '-e', `${commit}^{commit}`);
            }
        } else {
            commit = git(directory, 'merge-base', 'HEAD', commit).trim();
        }
        return git(directory, 'show', `${commit}:./${basename(lockfilePath)}`);
    } catch {
        if (base.exact) {
            console.error(
                `Dependency quarantine: the base commit ${base.commit} could not be read, so nothing is admitted early.`,
            );
        }
        return null;
    }
}

/**
 * What a lockfile locks, as `name -> Map(version -> [{ id, registry }])`. Each
 * record is one artifact: `id` is the integrity the lockfile records and
 * `registry` the origin it comes from, and one version can hold several.
 * Returns null when the text cannot be read as a lockfile.
 */
export function lockVersions(text, defaultRegistry, firstPartyRegistries) {
    try {
        const versions = new Map();
        for (const entry of collectThirdPartyPackages(
            JSON.parse(text),
            defaultRegistry,
            firstPartyRegistries,
        )) {
            if (!versions.has(entry.name)) versions.set(entry.name, new Map());
            const byVersion = versions.get(entry.name);
            if (!byVersion.has(entry.version)) byVersion.set(entry.version, []);
            byVersion
                .get(entry.version)
                .push({ id: entry.integrity, registry: entry.registry });
        }
        return versions;
    } catch {
        return null;
    }
}

/** True when `records` holds the artifact `{ id, registry }`. */
function holdsArtifact(records, artifact) {
    return (records ?? []).some(
        (record) =>
            record.id === artifact.id && record.registry === artifact.registry,
    );
}

/**
 * Decide whether a package inside the window is a security fix, judged inside
 * this lockfile and its own base, on the artifact's full identity (name,
 * version, registry origin and integrity). `view` is `{ current, base,
 * baseJudged }`, the lockfiles as `lockVersions` reads them, `baseJudged` being
 * true only for a base this gate judged when it was committed. Returns `{
 * unchanged: true }` when such a base holds that same artifact, `{ replaced,
 * fixes }` (advisory id to the fixed version that closes the replaced version's
 * interval and covers the candidate) when it is a security fix, `null` when it
 * is neither, and `{ reason }` when the advisory source could not say.
 *
 * It is a security fix when, with the replaced versions being the base's
 * artifacts of this package from the candidate's registry that this lockfile no
 * longer holds: the candidate has a lockfile integrity and is semver; OSV has
 * at least one active advisory that names this package and contains a replaced
 * version; every such advisory settles as fixed (see `judgeAdvisory`); and OSV
 * has no active advisory for the candidate.
 */
export async function judgeYoungEntry(
    entry,
    view,
    advisoryApi,
    deadline,
    publicOrigin,
) {
    const artifact = { id: entry.integrity, registry: entry.registry };
    if (!artifact.id) return null;
    if (
        view.baseJudged &&
        holdsArtifact(view.base?.get(entry.name)?.get(entry.version), artifact)
    ) {
        return { unchanged: true };
    }
    // Advisories are credited only for the registry they describe: the public
    // npm registry. Any other origin keeps the ordinary window, decided before
    // OSV is asked.
    if (artifact.registry !== publicOrigin) return null;
    if (parseSemver(entry.version) === null || !view.base) return null;
    const replaced = [];
    for (const [version, records] of view.base.get(entry.name) ?? []) {
        for (const record of records) {
            if (
                record.registry !== artifact.registry ||
                version === entry.version
            ) {
                continue;
            }
            if (
                holdsArtifact(
                    view.current.get(entry.name)?.get(version),
                    record,
                )
            ) {
                continue;
            }
            if (!replaced.includes(version)) replaced.push(version);
        }
    }
    if (
        replaced.length === 0 ||
        replaced.some((version) => parseSemver(version) === null)
    ) {
        return null;
    }
    try {
        const fixes = new Map();
        for (const version of replaced) {
            for (const record of await fetchAdvisories(
                advisoryApi,
                entry.name,
                version,
                deadline,
                true,
            )) {
                const verdict = judgeAdvisory(
                    record,
                    entry.name,
                    version,
                    entry.version,
                );
                if (verdict.kind === 'unrelated') continue;
                if (verdict.kind === 'unproven') return null;
                fixes.set(record.id, verdict.fixed);
            }
        }
        if (fixes.size === 0) return null;
        const own = await fetchAdvisories(
            advisoryApi,
            entry.name,
            entry.version,
            deadline,
            false,
        );
        if (own.length > 0) return null;
        return { replaced, fixes };
    } catch (cause) {
        return {
            reason: deadline.aborted
                ? 'the run passed its time bound'
                : cause instanceof Error
                  ? cause.message
                  : String(cause),
        };
    }
}

async function main() {
    rejectUnrecognizedTrustEnvVars();
    const options = parseArguments(process.argv.slice(2));
    const quarantineDays = resolveQuarantineDays(options);
    const lockfilePath = resolveLockfilePath(options);

    const defaultRegistry = resolveDefaultRegistry(options);
    const firstPartyRegistries = resolveFirstPartyRegistries(options);
    const advisoryApi = resolveAdvisoryApi(options);
    const baseSource = resolveBase(options);

    const lockfile = JSON.parse(readFileSync(lockfilePath, 'utf8'));
    const packages = collectThirdPartyPackages(
        lockfile,
        defaultRegistry,
        firstPartyRegistries,
    );

    if (quarantineDays === 0) {
        console.log(
            'Dependency quarantine window is 0 days; nothing to check.',
        );
        return;
    }

    const cutoff = Date.now() - quarantineDays * MILLISECONDS_PER_DAY;
    const timesByPackage = new Map();
    const violations = [];
    const young = [];
    const unknown = [];
    const unconfirmed = [];
    let securityFixes = 0;
    let alreadyLocked = 0;
    const overall = new AbortController();
    const timer = setTimeout(
        () => overall.abort(new Error('overall time limit reached')),
        OVERALL_TIMEOUT_MS,
    );
    timer.unref();

    for (const entry of packages) {
        if (overall.signal.aborted) {
            console.error(
                `Dependency quarantine: the run passed its ${OVERALL_TIMEOUT_MS} ms bound before ${entry.name}@${entry.version} was checked.`,
            );
            unknown.push(entry);
            continue;
        }
        const cacheKey = `${entry.registry} ${entry.name}`;
        if (!timesByPackage.has(cacheKey)) {
            // A single unreachable package must not discard every violation
            // already found in this loop: route the failure into the same
            // `unknown` bucket used for a missing publish date, and keep
            // going. `main()`'s own top-level `.catch` remains the backstop
            // for anything unrelated to a single package lookup.
            let times;
            try {
                times = await fetchPublishTimes(
                    entry.registry,
                    entry.name,
                    overall.signal,
                );
            } catch (cause) {
                console.error(
                    cause instanceof Error ? cause.message : String(cause),
                );
                unknown.push(entry);
                timesByPackage.set(cacheKey, null);
                continue;
            }
            timesByPackage.set(cacheKey, times);
        }
        const times = timesByPackage.get(cacheKey);
        if (times === null) {
            // A previous entry sharing this (registry, name) already failed
            // to fetch; every version of that package is unknown, not just
            // the one that triggered the fetch.
            unknown.push(entry);
            continue;
        }
        const published = times[entry.version];
        if (typeof published !== 'string') {
            unknown.push(entry);
            continue;
        }
        const publishedAt = Date.parse(published);
        if (Number.isNaN(publishedAt)) {
            unknown.push(entry);
            continue;
        }
        if (publishedAt > cutoff) {
            young.push({
                ...entry,
                published,
                clears: new Date(
                    publishedAt + quarantineDays * MILLISECONDS_PER_DAY,
                ).toISOString(),
            });
        }
    }

    if (young.length > 0) {
        const view = {
            current: lockVersions(
                readFileSync(lockfilePath, 'utf8'),
                defaultRegistry,
                firstPartyRegistries,
            ),
        };
        const baseLockfile =
            options['base-lockfile'] ||
            process.env['EZCLASSIFY_DEPENDENCY_AGE_BASE_LOCKFILE'];
        const baseText = baseLockfile
            ? readBaseLockfileFile(baseLockfile)
            : readBaseLockfile(lockfilePath, baseSource);
        view.baseJudged = !baseLockfile;
        view.base =
            baseText === null
                ? null
                : lockVersions(baseText, defaultRegistry, firstPartyRegistries);
        for (const entry of young) {
            const verdict = await judgeYoungEntry(
                entry,
                view,
                advisoryApi,
                overall.signal,
                new URL(defaultRegistry).origin,
            );
            if (verdict === null) {
                violations.push(entry);
            } else if (verdict.reason !== undefined) {
                unconfirmed.push({ entry, reason: verdict.reason });
            } else if (verdict.unchanged) {
                alreadyLocked += 1;
            } else {
                securityFixes += 1;
                console.log(
                    `Dependency quarantine security fix: ${entry.name}@${entry.version} replaces ${verdict.replaced.join(', ')}; ` +
                        `${[...verdict.fixes].map(([id, fixed]) => `${id} fixed in ${fixed}`).join(', ')}.`,
                );
            }
        }
    }
    clearTimeout(timer);

    if (unconfirmed.length > 0) {
        for (const { entry, reason } of unconfirmed) {
            console.error(
                `Dependency quarantine: ${entry.name}@${entry.version}: the advisory source could not confirm a security fix: ${reason}.`,
            );
        }
        process.exitCode = 1;
    }

    if (unknown.length > 0) {
        for (const entry of unknown) {
            console.error(
                `Dependency quarantine: ${entry.registry} reports no publish date for ${entry.name}@${entry.version}.`,
            );
        }
        process.exitCode = 1;
    }

    if (violations.length > 0) {
        console.error(
            `Dependency quarantine: ${violations.length} third-party package(s) were published less than ${quarantineDays} day(s) ago.`,
        );
        for (const violation of violations) {
            console.error(
                `  ${violation.name}@${violation.version} published ${violation.published}, clears ${violation.clears}`,
            );
        }
        console.error(
            'Wait out the window, or pin an older version, before taking these in.',
        );
        process.exitCode = 1;
    }

    if (process.exitCode) return;

    console.log(
        securityFixes > 0 || alreadyLocked > 0
            ? `Dependency quarantine passed: ${packages.length} third-party package(s). Admitted ${securityFixes} security fix(es) and ${alreadyLocked} package(s) already locked unchanged on the base; every other package is older than ${quarantineDays} day(s).`
            : `Dependency quarantine passed: ${packages.length} third-party package(s) are all older than ${quarantineDays} day(s).`,
    );
}

// Run only as a script; `select-security-fixes.mjs` imports the judgment.
if (
    process.argv[1] &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
    main().catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    });
}
