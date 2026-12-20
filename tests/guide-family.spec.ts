/**
 * The guide family on a context-bound client: the plural view accessor, the
 * fan-out evaluation built on it, and the synchronous metadata accessors the
 * resolved Context feeds.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EzClassifyClient } from '../src/ezclassify-client';
import { connectContext } from '../src/connect';
import { ctxSchemeResourceBody, mockResponse, stubFetch } from './fetch-mock';
import { corpusResult } from './contract-fixtures';

function envelope(result: unknown) {
    return {
        resolution: {
            contextId: 'records',
            resolvedVersion: '1.2.3',
            artifacts: [],
        },
        result,
    };
}

/** A guide view item the contract accepts, named by id. */
function rule(id: string) {
    return {
        dependsOn: [],
        rule: {
            artifact: { kind: 'guide', id: 'records-guide', version: '3.1.0' },
            ruleId: id,
            ruleDigest: 'a'.repeat(64),
        },
        isComputed: false,
        matcherLabels: [],
        name: id,
        outcomeText: '',
        overrides: [],
    };
}

const GUIDE_VIEW = {
    id: 'records-guide',
    name: 'Records Guide',
    description: '',
    categories: [],
    uncategorized: [],
};

const RECORDS_GUIDE = {
    id: 'records-guide',
    version: 'latest',
    resolvedVersion: '3.1.0',
};

/** The description `GET /v1/ctx/records/1.2.3` answers with. */
function describeBody(guides: Array<Record<string, string>>) {
    return {
        id: 'records',
        version: '1.2.3',
        scheme: { id: 'levels', version: '2.0.0', resolvedVersion: '2.0.0' },
        schemes: [
            {
                selector: 'levels',
                id: 'levels',
                version: '2.0.0',
                roles: ['primary'],
            },
        ],
        ...(guides.length > 0 ? { guides } : {}),
    };
}

describe('GuideOps family', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        fetchMock = stubFetch();
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    /** A client that has not read its Context description yet. */
    function ctxClient() {
        return new EzClassifyClient('https://api.example.com', {
            contextId: 'records',
            contextVersion: '1.2.3',
            disableCache: true,
        });
    }

    /** A client holding the description `connectContext()` would have read. */
    function resolvedClient(
        guides: Array<{ id: string; version: string; resolvedVersion: string }>,
    ) {
        const client = ctxClient();
        client._contextDescription = {
            id: 'records',
            version: '1.2.3',
            scheme: {
                id: 'levels',
                version: '2.0.0',
                resolvedVersion: '2.0.0',
            },
            schemes: [
                {
                    selector: 'levels',
                    id: 'levels',
                    version: '2.0.0',
                    roles: ['primary'],
                },
            ],
            layers: [],
            guides,
            crosswalks: [],
        };
        return client;
    }

    /**
     * Answer the description, the scheme resources and each guide view, the
     * last through `guideView` with the guide id the request names.
     */
    function serve(
        guides: Array<Record<string, string>>,
        guideView: (guideId: string | null) => Response,
    ) {
        fetchMock.mockImplementation((url: string) => {
            const parsed = new URL(url);
            if (parsed.pathname.endsWith('/guide/view')) {
                return Promise.resolve(
                    guideView(parsed.searchParams.get('guideId')),
                );
            }
            const resource = ctxSchemeResourceBody(url);
            if (resource !== undefined) {
                return Promise.resolve(
                    mockResponse(200, JSON.stringify(resource)),
                );
            }
            return Promise.resolve(
                mockResponse(200, JSON.stringify(describeBody(guides))),
            );
        });
    }

    /** The guide view requests sent so far, by the guide id each named. */
    function guideViewRequests(): Array<string | null> {
        return fetchMock.mock.calls
            .map(([url]) => new URL(url as string))
            .filter((url) => url.pathname.endsWith('/guide/view'))
            .map((url) => url.searchParams.get('guideId'));
    }

    it('reads the description, then asks for each declared guide by id', async () => {
        serve([RECORDS_GUIDE], () =>
            mockResponse(200, JSON.stringify(envelope(GUIDE_VIEW))),
        );

        const views = await ctxClient().guide.buildGuideViews();

        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
            'https://api.example.com/v1/ctx/records/1.2.3',
            'https://api.example.com/v1/ctx/records/1.2.3/guide/view?guideId=records-guide',
        ]);
        expect(fetchMock.mock.calls[1][1].method).toBe('GET');
        expect(fetchMock.mock.calls[1][1].body).toBeUndefined();
        expect(views).toEqual([GUIDE_VIEW]);
    });

    it('a guide-view server failure propagates', async () => {
        fetchMock.mockResolvedValue(
            mockResponse(
                500,
                JSON.stringify({ code: 'INTERNAL', message: 'boom' }),
            ),
        );

        await expect(ctxClient().guide.buildGuideViews()).rejects.toThrow();
    });

    it('a resource 404 propagates', async () => {
        // A Context that does not exist is a real failure, not an empty view
        // list.
        fetchMock.mockResolvedValue(
            mockResponse(
                404,
                JSON.stringify({
                    code: 'NOT_FOUND',
                    message: 'Context not found: records',
                }),
            ),
        );

        await expect(ctxClient().guide.buildGuideViews()).rejects.toThrow(
            'Context not found: records',
        );
    });

    it('asks for no guide view at all when the resolved Context declares none', async () => {
        const views = await resolvedClient([]).guide.buildGuideViews();

        expect(views).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('names every guide the resolved Context declares', async () => {
        serve([], (guideId) =>
            mockResponse(
                200,
                JSON.stringify(envelope({ ...GUIDE_VIEW, id: guideId })),
            ),
        );

        const views = await resolvedClient([
            RECORDS_GUIDE,
            { id: 'legal-guide', version: '1.0.0', resolvedVersion: '1.0.0' },
        ]).guide.buildGuideViews();

        expect(views.map((v) => v.id)).toEqual([
            'records-guide',
            'legal-guide',
        ]);
    });

    it('asks the server to roll up a selection that spans two guides in one evaluation', async () => {
        const combined = corpusResult('ctx-guide-evaluate.selections');
        fetchMock.mockResolvedValue(
            mockResponse(200, JSON.stringify(envelope(combined))),
        );

        // Both guides use the rule id `shared-rule`; each selection names its
        // guide, so the two go out as two rules.
        const result = await resolvedClient([
            RECORDS_GUIDE,
            { id: 'legal-guide', version: '1.0.0', resolvedVersion: '1.0.0' },
        ]).guide.evaluate([
            { guideId: 'records-guide', ruleIds: ['shared-rule'] },
            { guideId: 'legal-guide', ruleIds: ['shared-rule'] },
        ]);

        expect(result).toEqual(combined);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0][0]).toBe(
            'https://api.example.com/v1/ctx/records/1.2.3/guide/evaluate',
        );
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
            selections: [
                { guideId: 'records-guide', ruleIds: ['shared-rule'] },
                { guideId: 'legal-guide', ruleIds: ['shared-rule'] },
            ],
        });
    });

    it('sends a guide id exactly as given, a blank one included', async () => {
        fetchMock.mockImplementation(() =>
            Promise.resolve(
                mockResponse(200, JSON.stringify(envelope(GUIDE_VIEW))),
            ),
        );
        const c = ctxClient();

        await c.guide.buildGuideView('');
        await c.guide.scan('text', '').catch(() => undefined);

        const [viewUrl] = fetchMock.mock.calls[0] as [string];
        expect(new URL(viewUrl).search).toBe('?guideId=');
        const [, scanInit] = fetchMock.mock.calls[1] as [string, RequestInit];
        expect(JSON.parse(scanInit.body as string)).toEqual({
            text: 'text',
            guideId: '',
        });
    });

    it('identifies the missing guide in structured error detail', async () => {
        fetchMock.mockResolvedValue(
            mockResponse(
                404,
                JSON.stringify({
                    code: 'NOT_FOUND',
                    detail: {
                        parameter: 'guideId',
                        resource: { kind: 'guide', id: 'nope' },
                    },
                    message: 'Guide not found in context: nope',
                }),
            ),
        );

        const err = await ctxClient()
            .guide.buildGuideView('nope')
            .catch((error: unknown) => error);

        expect(err).toMatchObject({
            status: 404,
            code: 'NOT_FOUND',
            detail: { resource: { kind: 'guide', id: 'nope' } },
        });
    });

    it('refuses the synchronous metadata accessors until load() settles', () => {
        const c = resolvedClient([RECORDS_GUIDE]);

        // An empty answer would read as a Context that declares no guide.
        expect(() => c.guide.listGuideMeta()).toThrow(/load\(\)/);
        expect(() => c.guide.listGuides()).toThrow(/load\(\)/);
        expect(() => c.guide.getGuideMeta()).toThrow(/load\(\)/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reports loaded guide metadata from the description and the guide view', async () => {
        serve([], () =>
            mockResponse(
                200,
                JSON.stringify(
                    envelope({
                        id: 'records-guide',
                        name: 'Records Guide',
                        description: 'Retention rules',
                        categories: [
                            {
                                id: 'a',
                                label: 'A',
                                items: [rule('a1'), rule('a2')],
                            },
                            { id: 'b', label: 'B', items: [rule('b1')] },
                        ],
                        uncategorized: [rule('u1')],
                        vocabulary: { guidebook: { singular: 'SGC' } },
                        marking: 'OPEN',
                    }),
                ),
            ),
        );
        const c = resolvedClient([RECORDS_GUIDE]);

        await c.load();

        expect(c.guide.listGuideMeta()).toEqual([
            {
                id: 'records-guide',
                version: '3.1.0',
                name: 'Records Guide',
                description: 'Retention rules',
                marking: 'OPEN',
                ruleCount: 4,
                // The guide overrode only the singular; the plural falls back
                // to the generic noun the GuideMetaView contract names.
                referenceSurfaceLabel: {
                    singular: 'SGC',
                    plural: 'Guidebooks',
                },
            },
        ]);
        expect(c.guide.getGuideMeta()?.id).toBe('records-guide');
        expect(c.guide.getGuideMeta('records-guide')?.ruleCount).toBe(4);
        expect(c.guide.getGuideMeta('legal-guide')).toBeUndefined();

        // listGuides() is a metadata-only view of the same held metadata, not
        // a second copy that could disagree with listGuideMeta().
        expect(c.guide.listGuides()).toEqual([
            {
                id: 'records-guide',
                name: 'Records Guide',
                version: '3.1.0',
                description: 'Retention rules',
                schemeId: 'levels',
            },
        ]);
    });

    it('rejects a load whose guide view fails, and the next load reads only that guide again', async () => {
        const LEGAL_GUIDE = {
            id: 'legal-guide',
            version: 'latest',
            resolvedVersion: '1.0.0',
        };
        let legalFails = true;
        serve([], (guideId) =>
            guideId === 'legal-guide' && legalFails
                ? mockResponse(
                      500,
                      JSON.stringify({ code: 'INTERNAL', message: 'boom' }),
                  )
                : mockResponse(
                      200,
                      JSON.stringify(envelope({ ...GUIDE_VIEW, id: guideId })),
                  ),
        );
        const c = resolvedClient([RECORDS_GUIDE, LEGAL_GUIDE]);

        await expect(c.load()).rejects.toThrow('boom');
        expect(() => c.guide.listGuideMeta()).toThrow(/load\(\)/);
        const sentBefore = fetchMock.mock.calls.length;

        legalFails = false;
        await c.load();

        // Only the guide that failed is read again: the other guide and the
        // scheme resources stayed held.
        expect(fetchMock.mock.calls.length - sentBefore).toBe(1);
        expect(guideViewRequests().slice(-1)).toEqual(['legal-guide']);
        expect(c.guide.listGuideMeta().map((g) => g.id)).toEqual([
            'records-guide',
            'legal-guide',
        ]);
    });

    it('loads guide metadata with load() after a connect that read only the description', async () => {
        serve([RECORDS_GUIDE], () =>
            mockResponse(200, JSON.stringify(envelope(GUIDE_VIEW))),
        );
        const client = await connectContext({
            baseUrl: 'https://api.example.com',
            contextId: 'records',
            contextVersion: '1.2.3',
        });
        expect(guideViewRequests()).toEqual([]);

        await client.load();

        expect(client.guide.listGuideMeta()).toEqual([
            {
                id: 'records-guide',
                version: '3.1.0',
                name: 'Records Guide',
                ruleCount: 0,
                referenceSurfaceLabel: {
                    singular: 'Guidebook',
                    plural: 'Guidebooks',
                },
            },
        ]);
        client.destroy();
    });
});
