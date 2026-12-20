/**
 * The scheme view a Context-bound client assembles over REST has the shape of
 * the view the engine answers in process.
 *
 * The recordings cannot compare values: the in-process `getScheme` answers are
 * recorded for the `ref-scheme-1` and `ref-surfaces-1` fixtures, and the REST
 * scheme resources for the `ez-full` Context's `ez-test` scheme. What they can
 * hold to account is the shape. Every member the client reports is one the
 * engine reports, with the same JSON type, down to the members of each
 * collection entry; and every member the engine always reports, the client
 * reports too. The one exception is `partScope`, which the REST summary leaves
 * out by contract because it describes the scheme without revealing its rules.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SchemePublicView } from '@ezclassify/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectContext } from '../src/connect';
import { mockResponse, stubFetch } from './fetch-mock';
import { corpusBody, fullContextGuideView } from './contract-fixtures';

/** Members the engine's view carries that the REST summary omits by contract. */
const SERVER_ONLY_MEMBERS = new Set(['partScope']);

/**
 * Optional members `ConceptView` declares that the recorded fixtures never
 * author, so no recorded engine answer shows them. The REST concepts read
 * carries them for `ez-test`; their type is the declared one.
 */
const UNRECORDED_OPTIONAL_MEMBERS = new Map([
    ['concepts[].citation', 'string'],
]);

/** The view members that are lists of entries with members of their own. */
const COLLECTIONS = [
    'concepts',
    'categories',
    'formats',
    'scopes',
    'labelPresets',
] as const;

const UNLAYERED: Array<[suffix: string, caseId: string]> = [
    ['/scheme/concepts', 'ctx-scheme-concepts.full'],
    ['/scheme/categories', 'ctx-scheme-categories.full'],
    ['/scheme/formats', 'ctx-scheme-formats.full'],
    ['/scheme/scopes', 'ctx-scheme-scopes.full'],
    ['/scheme/label-presets', 'ctx-scheme-label-presets.full'],
    ['/scheme', 'ctx-scheme-summary.full'],
];

/**
 * The engine's own `getScheme` answers, as the conformance recordings hold
 * them.
 */
function recordedEngineViews(): SchemePublicView[] {
    const here = dirname(fileURLToPath(import.meta.url));
    const file = resolve(
        here,
        '../vendor/spec/recordings/v1/format-coverage.recordings.json',
    );
    const { responses } = JSON.parse(readFileSync(file, 'utf8')) as {
        responses: Record<string, { method: string; response: unknown }>;
    };
    return Object.values(responses)
        .filter((recorded) => recorded.method === 'getScheme')
        .map((recorded) => recorded.response as SchemePublicView);
}

function jsonType(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}

/** Every member name across `objects`, with each JSON type it is seen with. */
function memberTypes(objects: readonly object[]): Map<string, Set<string>> {
    const types = new Map<string, Set<string>>();
    for (const object of objects) {
        for (const [name, value] of Object.entries(object)) {
            if (value === undefined) continue;
            const seen = types.get(name) ?? new Set<string>();
            seen.add(jsonType(value));
            types.set(name, seen);
        }
    }
    return types;
}

/**
 * The ways `client` differs in shape from `engine`, as readable lines; empty
 * when the client's view has the engine's shape.
 */
function shapeDifferences(
    client: SchemePublicView,
    engine: readonly SchemePublicView[],
): string[] {
    const differences: string[] = [];
    const engineMembers = memberTypes(engine);
    for (const [name, value] of Object.entries(client)) {
        if (value === undefined) continue;
        const types = engineMembers.get(name);
        if (!types) differences.push(`${name}: the engine never reports it`);
        else if (!types.has(jsonType(value))) {
            differences.push(
                `${name}: ${jsonType(value)}, the engine's is ${[...types].join(' or ')}`,
            );
        }
    }
    for (const name of engineMembers.keys()) {
        if (SERVER_ONLY_MEMBERS.has(name)) continue;
        if (name === 'defaultPartOutputFormat' && !client.hasParts) continue;
        const always = engine.every(
            (view) =>
                (view as unknown as Record<string, unknown>)[name] !==
                undefined,
        );
        const reported =
            (client as unknown as Record<string, unknown>)[name] !== undefined;
        if (always && !reported) {
            differences.push(`${name}: the engine always reports it`);
        }
    }
    for (const collection of COLLECTIONS) {
        const engineEntries = memberTypes(
            engine.flatMap((view) => (view[collection] ?? []) as object[]),
        );
        const clientEntries = (client[collection] ?? []) as object[];
        for (const [name, types] of memberTypes(clientEntries)) {
            const engineTypes =
                engineEntries.get(name) ??
                (UNRECORDED_OPTIONAL_MEMBERS.has(`${collection}[].${name}`)
                    ? new Set([
                          UNRECORDED_OPTIONAL_MEMBERS.get(
                              `${collection}[].${name}`,
                          ) as string,
                      ])
                    : undefined);
            if (!engineTypes) {
                differences.push(
                    `${collection}[].${name}: the engine never reports it`,
                );
                continue;
            }
            for (const type of types) {
                if (!engineTypes.has(type)) {
                    differences.push(
                        `${collection}[].${name}: ${type}, the engine's is ${[...engineTypes].join(' or ')}`,
                    );
                }
            }
        }
    }
    return differences;
}

describe('the scheme view over REST has the shape of the engine view', () => {
    const originalFetch = globalThis.fetch;
    let fetchMock: ReturnType<typeof vi.fn>;

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    async function remoteView(): Promise<SchemePublicView> {
        fetchMock = stubFetch();
        fetchMock.mockImplementation((url: string, init?: RequestInit) => {
            const path = url.split('?')[0] ?? '';
            const resource = UNLAYERED.find(([suffix]) =>
                path.endsWith(suffix),
            );
            const payload = path.endsWith('/v1/ctx/ez-full/1.0.0/guide/view')
                ? fullContextGuideView(url, init)
                : resource
                  ? corpusBody(resource[1])
                  : path.endsWith('/v1/health')
                    ? corpusBody('health.ok')
                    : corpusBody('ctx-describe.ok');
            return Promise.resolve(mockResponse(200, JSON.stringify(payload)));
        });
        const client = await connectContext({
            baseUrl: 'https://api.example.com',
            contextId: 'ez-full',
            contextVersion: '1.0.0',
        });
        try {
            await client.load();
            return structuredClone(client.scheme.getScheme());
        } finally {
            client.destroy();
        }
    }

    const engine = recordedEngineViews();

    it('has recorded engine views to compare against', () => {
        expect(engine.length).toBeGreaterThanOrEqual(2);
        expect(
            engine.map((view) => view.id),
            'the recordings and the REST corpus describe different schemes, so only shape is compared',
        ).not.toContain('ez-test');
    });

    it('reports only members the engine reports, with the same types, and every member the engine always reports', async () => {
        const client = await remoteView();
        expect(client.id).toBe('ez-test');
        expect(client.hasParts).toBe(false);
        expect(client.defaultPartOutputFormat).toBeUndefined();
        for (const view of engine) {
            expect(view.hasParts).toBe(true);
            expect(view.defaultPartOutputFormat).toEqual(expect.any(String));
        }
        expect(shapeDifferences(client, engine)).toEqual([]);
    });

    it('says whether the whole has category requirements, as the engine does', async () => {
        const client = await remoteView();
        expect(typeof client.hasWholeCategoryRequirements).toBe('boolean');
        for (const view of engine) {
            expect(typeof view.hasWholeCategoryRequirements).toBe('boolean');
        }
    });

    it('a view that renamed a member or dropped one the engine always reports would be told apart (negative control)', async () => {
        const client = (await remoteView()) as unknown as Record<
            string,
            unknown
        >;
        const renamed = {
            ...client,
            wholeRequirements: client.hasWholeCategoryRequirements,
        };
        delete renamed.hasWholeCategoryRequirements;
        expect(
            shapeDifferences(renamed as unknown as SchemePublicView, engine),
        ).toEqual([
            'wholeRequirements: the engine never reports it',
            'hasWholeCategoryRequirements: the engine always reports it',
        ]);

        const concepts = client.concepts as Array<Record<string, unknown>>;
        const retyped = {
            ...client,
            concepts: concepts.map((concept) => ({
                ...concept,
                categories: String(concept.categories),
            })),
        };
        expect(
            shapeDifferences(retyped as unknown as SchemePublicView, engine),
        ).toEqual(["concepts[].categories: string, the engine's is array"]);
    });
});
