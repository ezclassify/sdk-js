import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
    new URL('./ci-contracts-snapshot.mjs', import.meta.url),
);
const roots: string[] = [];

const committed =
    JSON.stringify(
        {
            name: 'fixture',
            dependencies: { '@ezclassify/types': '^1.0.0-0' },
            devDependencies: {
                '@ezclassify/conformance': '^1.0.0-0',
                '@ezclassify/conformance-server': '^1.0.0-0',
                '@ezclassify/openapi': '^1.0.0-0',
                '@ezclassify/tsconfig': '^1.0.0-0',
                '@ezclassify/rest-client': '^2.0.0',
                'vitest': '^4.0.0',
            },
        },
        null,
        4,
    ) + '\n';

function checkout(): string {
    const root = mkdtempSync(join(tmpdir(), 'sdk-js-contracts-snapshot-'));
    roots.push(root);
    writeFileSync(join(root, 'package.json'), committed);
    const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('add', 'package.json');
    git(
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        'commit',
        '-qm',
        'x',
    );
    return root;
}

function run(root: string, mode: string, env: Record<string, string> = {}) {
    return spawnSync(process.execPath, [script, mode], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_ACTIONS: 'true', ...env },
    });
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('contracts snapshot pin for CI installs', () => {
    it('pins exactly the five contracts packages and keeps the file layout', () => {
        const root = checkout();
        const result = run(root, 'pin', {
            CONTRACTS_SNAPSHOT: '1.0.0-dev.40',
        });
        expect(result.status).toBe(0);
        const text = readFileSync(join(root, 'package.json'), 'utf8');
        const manifest = JSON.parse(text);
        expect(manifest.dependencies['@ezclassify/types']).toBe('1.0.0-dev.40');
        for (const name of [
            'conformance',
            'conformance-server',
            'openapi',
            'tsconfig',
        ]) {
            expect(manifest.devDependencies[`@ezclassify/${name}`]).toBe(
                '1.0.0-dev.40',
            );
        }
        expect(manifest.devDependencies['@ezclassify/rest-client']).toBe(
            '^2.0.0',
        );
        expect(manifest.devDependencies.vitest).toBe('^4.0.0');
        expect(text).toBe(committed.replaceAll('^1.0.0-0', '1.0.0-dev.40'));
    });

    it('restores the committed manifest after the install', () => {
        const root = checkout();
        run(root, 'pin', { CONTRACTS_SNAPSHOT: '1.0.0-dev.40' });
        const result = run(root, 'restore');
        expect(result.status).toBe(0);
        expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
            committed,
        );
        expect(
            execFileSync('git', ['status', '--porcelain'], {
                cwd: root,
                encoding: 'utf8',
            }),
        ).toBe('');
    });

    it('refuses to pin without a verified version', () => {
        const root = checkout();
        const result = run(root, 'pin');
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('Missing verified Contracts version');
        expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
            committed,
        );
    });

    it('refuses to run outside GitHub Actions', () => {
        const root = checkout();
        const result = run(root, 'pin', {
            GITHUB_ACTIONS: '',
            CONTRACTS_SNAPSHOT: '1.0.0-dev.40',
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('disposable GitHub Actions checkout');
        expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
            committed,
        );
    });
});
