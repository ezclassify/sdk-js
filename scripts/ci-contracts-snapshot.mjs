#!/usr/bin/env node
/**
 * Pins the five public contracts packages to the exact snapshot a pull request
 * resolved, for the duration of one CI install.
 *
 * The committed manifests keep their `^1.0.0-0` ranges. `pin` rewrites them in
 * the disposable checkout before `deps:relock` runs, so the resolver and `npm
 * ci` can only land on that version; `deps:relock` strips and restores
 * `@ezclassify` ranges around its bounded pass and carries the exact pin
 * through unchanged. `restore` puts the committed manifests back once the
 * install is done, which keeps the final clean-tree check meaningful. The
 * installed versions are proved by `check-installed-public-deps.mjs`, which
 * compares every installed copy against the same version.
 *
 * Usage: CONTRACTS_SNAPSHOT=<version> node scripts/ci-contracts-snapshot.mjs
 * pin|restore
 *
 * @module
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const PACKAGES = new Set([
    '@ezclassify/types',
    '@ezclassify/tsconfig',
    '@ezclassify/openapi',
    '@ezclassify/conformance',
    '@ezclassify/conformance-server',
]);
const FIELDS = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
];

if (process.env.GITHUB_ACTIONS !== 'true') {
    throw new Error(
        'Use this helper only in a disposable GitHub Actions checkout',
    );
}

const manifests = execFileSync(
    'git',
    ['ls-files', '-z', '--', 'package.json', '*/package.json'],
    { encoding: 'utf8' },
)
    .split('\0')
    .filter(Boolean);

switch (process.argv[2]) {
    case 'pin': {
        const version = process.env.CONTRACTS_SNAPSHOT;
        if (!version) throw new Error('Missing verified Contracts version');
        let pinned = 0;
        for (const path of manifests) {
            const text = readFileSync(path, 'utf8');
            const data = JSON.parse(text);
            let changed = false;
            for (const field of FIELDS) {
                for (const name of Object.keys(data[field] ?? {})) {
                    if (!PACKAGES.has(name)) continue;
                    data[field][name] = version;
                    changed = true;
                    pinned += 1;
                }
            }
            if (!changed) continue;
            // Keep the file's own indent so the pin touches only the ranges.
            const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? 4;
            writeFileSync(path, JSON.stringify(data, null, indent) + '\n');
        }
        if (pinned === 0) throw new Error('No contracts dependency found');
        console.log(`Pinned ${pinned} contracts ranges to ${version}`);
        break;
    }
    case 'restore':
        execFileSync('git', ['restore', '--worktree', '--', ...manifests]);
        console.log('Restored the committed manifests');
        break;
    default:
        throw new Error('Expected pin or restore');
}
