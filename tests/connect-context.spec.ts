/**
 * Tests for connectContext() and named/versioned context behavior, including
 * 404 context-not-found distinguishability.
 *
 * A missing Context surfaces as `EzClassifyError` with `status` 404: callers
 * check `err instanceof EzClassifyError && err.status === 404`. There is no
 * dedicated subclass.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EzClassifyClient } from '../src/ezclassify-client';
import { EzClassifyError } from '../src/errors';
import { connectContext } from '../src/connect';
import { CLIENT_SPEC_VERSION } from '../src/spec-version';
import { ctxSchemeResourceBody, mockResponse, stubFetch } from './fetch-mock';
import { corpusBody, corpusResult } from './contract-fixtures';

/**
 * What `GET /v1/ctx/acme-prod/1.0.0` answers. It is the one request a
 * context-bound connect sends.
 */
const CTX_DESCRIBE = {
    id: 'acme-prod',
    version: '1.0.0',
    scheme: { id: 'levels', version: '1.0.0', resolvedVersion: '1.0.0' },
    schemes: [
        {
            selector: 'levels',
            id: 'levels',
            version: '1.0.0',
            roles: ['primary'],
        },
    ],
};

/** Answer every request a context-bound connect makes, by path. */
function mockConnectOk(fetchMock: ReturnType<typeof vi.fn>): void {
    fetchMock.mockImplementation((url: string) =>
        Promise.resolve(mockResponse(200, JSON.stringify(connectBody(url)))),
    );
}

/**
 * What a healthy server answers: the Context description, the six scheme
 * sub-resources `load()` assembles the profile from, and the health read
 * `ping()` sends.
 */
function connectBody(url: string): unknown {
    const resource = ctxSchemeResourceBody(url);
    if (resource !== undefined) return resource;
    if (url.includes('/v1/ctx/')) return CTX_DESCRIBE;
    return corpusBody('health.ok');
}

describe('connectContext: named/versioned context connections', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        fetchMock = stubFetch();
        vi.useFakeTimers({ shouldAdvanceTime: false });
    });

    afterEach(() => {
        vi.useRealTimers();
        globalThis.fetch = originalFetch;
    });

    // -----------------------------------------------------------------------
    // Happy-path connections
    // -----------------------------------------------------------------------
    describe('happy-path connect', () => {
        it('connects with contextId + contextVersion and returns EzClassifyClient', async () => {
            mockConnectOk(fetchMock);
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            expect(client).toBeInstanceOf(EzClassifyClient);
            expect(client.connected).toBe(true);
            client.destroy();
        });

        it.each([
            [
                'with a contextToken',
                { contextToken: 'signed-context-envelope' },
            ],
            ['without a contextToken', {}],
        ])(
            'connects with no contextVersion %s and lets the server choose',
            async (_label, token) => {
                mockConnectOk(fetchMock);
                const client = await connectContext({
                    baseUrl: 'https://api.example.com',
                    contextId: 'acme-prod',
                    ...token,
                });
                await client.load();
                const urls = fetchMock.mock.calls.map((call) =>
                    String(call[0]),
                );
                // The description asks for `latest`, which the runtime answers
                // with the token's default or the newest published version;
                // the profile legs then go to the concrete version it named.
                expect(urls).toContain(
                    'https://api.example.com/v1/ctx/acme-prod/latest',
                );
                expect(
                    urls.some((url) =>
                        url.includes('/v1/ctx/acme-prod/1.0.0/'),
                    ),
                ).toBe(true);
                expect(client.connected).toBe(true);
                client.destroy();
            },
        );

        it('reaches the token supplier through the entry point', async () => {
            // The whole point of a supplier is a credential the client can
            // re-resolve, from the entry point nearly every consumer uses.
            mockConnectOk(fetchMock);
            const token = vi.fn().mockReturnValue('fresh-token');

            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
                auth: { token },
            });

            const [, init] = fetchMock.mock.calls[0];
            const headers = init.headers as Record<string, string>;
            expect(headers['Authorization']).toBe('Bearer fresh-token');
            expect(token).toHaveBeenCalledWith({ forceRefresh: false });
            client.destroy();
        });

        it('sends the application id on the Context requests it makes', async () => {
            mockConnectOk(fetchMock);
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
                applicationId: 'case-intake-portal',
            });
            await client.load();
            await client.ping();
            const sent = fetchMock.mock.calls.map(
                ([url, init]: [string, RequestInit]) => [
                    url,
                    (init.headers as Record<string, string>)[
                        'x-ezclassify-application-id'
                    ],
                ],
            );
            // The health probe is not a Context request.
            expect(sent.at(-1)).toEqual([
                'https://api.example.com/v1/health',
                undefined,
            ]);
            expect(sent.length).toBeGreaterThan(1);
            for (const [, id] of sent.slice(0, -1)) {
                expect(id).toBe('case-intake-portal');
            }
            client.destroy();
        });

        it('never answers an access check from memory', async () => {
            // The round trip is the audit record, so a pinned client with the
            // cache on still sends every check.
            fetchMock.mockImplementation((url: string) =>
                Promise.resolve(
                    mockResponse(
                        200,
                        JSON.stringify(
                            url.endsWith('/access/check')
                                ? {
                                      resolution: {
                                          contextId: 'acme-prod',
                                          resolvedVersion: '1.0.0',
                                          artifacts: [],
                                      },
                                      result: corpusResult(
                                          'ctx-access-check.assertions',
                                      ),
                                  }
                                : connectBody(url),
                        ),
                    ),
                ),
            );
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.access.check([], { clearance: 'HIGH' });
            await client.access.check([], { clearance: 'HIGH' });
            expect(
                fetchMock.mock.calls.filter((call: [string, RequestInit]) =>
                    call[0].endsWith('/access/check'),
                ),
            ).toHaveLength(2);
            client.destroy();
        });

        describe('a Context held under another id', () => {
            // A held draft reports the Context its documents name, but the
            // server serves it only under the id it holds it under, at that
            // id's own versions. This server answers nothing else.
            const HELD = `sbx-${'0'.repeat(64)}`;
            const DRAFT_DESCRIBE = {
                ...CTX_DESCRIBE,
                id: 'case-records',
                version: '2.1.0',
            };

            function serveHeldAt(version: string): void {
                const held = `https://api.example.com/v1/ctx/${HELD}/${version}`;
                fetchMock.mockImplementation((url: string) => {
                    if (url === held)
                        return Promise.resolve(
                            mockResponse(200, JSON.stringify(DRAFT_DESCRIBE)),
                        );
                    if (url.startsWith(`${held}/scheme`))
                        return Promise.resolve(
                            mockResponse(
                                200,
                                JSON.stringify(ctxSchemeResourceBody(url)),
                            ),
                        );
                    return Promise.resolve(
                        mockResponse(
                            404,
                            JSON.stringify({
                                code: 'NOT_FOUND',
                                message: url,
                            }),
                        ),
                    );
                });
            }

            function profileUrls(): string[] {
                return fetchMock.mock.calls
                    .map((call) => String(call[0]))
                    .filter((url) => url.includes('/scheme'));
            }

            it('reads the profile under the held id at latest when the binding names no version', async () => {
                serveHeldAt('latest');
                const client = await connectContext({
                    baseUrl: 'https://api.example.com',
                    contextId: HELD,
                });
                try {
                    await client.load();
                    expect(client.connected).toBe(true);
                    expect(client.scheme.getScheme().id).toBe('levels');
                    const urls = profileUrls();
                    expect(urls).toHaveLength(6);
                    for (const url of urls) {
                        expect(url).toContain(`/v1/ctx/${HELD}/latest/scheme`);
                    }
                } finally {
                    client.destroy();
                }
            });

            it('reads the profile under the held id at the version the binding pins', async () => {
                serveHeldAt('0.0.0');
                const client = await connectContext({
                    baseUrl: 'https://api.example.com',
                    contextId: HELD,
                    contextVersion: '0.0.0',
                });
                try {
                    await client.load();
                    const urls = profileUrls();
                    expect(urls).toHaveLength(6);
                    for (const url of urls) {
                        expect(url).toContain(`/v1/ctx/${HELD}/0.0.0/scheme`);
                    }
                } finally {
                    client.destroy();
                }
            });
        });

        it('passes custom headers through', async () => {
            mockConnectOk(fetchMock);
            await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
                headers: { 'X-Tenant-Id': 'tenant-42' },
            });
            const [, init] = fetchMock.mock.calls[0];
            const headers = init.headers as Record<string, string>;
            expect(headers['X-Tenant-Id']).toBe('tenant-42');
        });

        it('reads the caller header map once, at construction', async () => {
            mockConnectOk(fetchMock);
            const headers: Record<string, string> = {
                'X-Tenant-Id': 'tenant-42',
            };
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
                headers,
            });
            headers['Authorization'] = 'Bearer added-later';
            await client.ping();
            const [, init] = fetchMock.mock.calls.at(-1);
            const sent = init.headers as Record<string, string>;
            expect(sent['X-Tenant-Id']).toBe('tenant-42');
            expect(sent['Authorization']).toBeUndefined();
            client.destroy();
        });

        it('refuses a timeout that would abort every request before it left', () => {
            expect(
                () =>
                    new EzClassifyClient('https://api.example.com', {
                        timeout: 0,
                    }),
            ).toThrow(EzClassifyError);
            expect(
                () =>
                    new EzClassifyClient('https://api.example.com', {
                        timeout: -5,
                    }),
            ).toThrow(EzClassifyError);
        });

        it('connects with the description alone, and load() reads the six scheme resources', async () => {
            mockConnectOk(fetchMock);
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            const urls = (): string[] =>
                fetchMock.mock.calls.map(([url]: [string]) => url);
            expect(urls()).toEqual([
                'https://api.example.com/v1/ctx/acme-prod/1.0.0',
            ]);
            expect(() => client.scheme.getScheme()).toThrow(EzClassifyError);

            await client.load();
            expect(urls().slice(1).sort()).toEqual(
                [
                    'https://api.example.com/v1/ctx/acme-prod/1.0.0/scheme',
                    'https://api.example.com/v1/ctx/acme-prod/1.0.0/scheme/categories',
                    'https://api.example.com/v1/ctx/acme-prod/1.0.0/scheme/concepts',
                    'https://api.example.com/v1/ctx/acme-prod/1.0.0/scheme/formats',
                    'https://api.example.com/v1/ctx/acme-prod/1.0.0/scheme/label-presets',
                    'https://api.example.com/v1/ctx/acme-prod/1.0.0/scheme/scopes',
                ].sort(),
            );
            client.destroy();
        });

        it("carries a surfaces scheme's outputs, their roles and the role defaults as the server resolved them", async () => {
            // The outputs are surface/view addresses. Each view states the
            // role of the markings it is a view of, and which view a role is
            // written in by default is the server's answer, carried on the
            // summary and on each view as `defaultFor`. `roleFormats` lists
            // the forms each role is read in, which the server works out from
            // the views that state that role; this client carries it as sent.
            const layout = {
                surface: 'record',
                mode: 'inline',
                view: 'short',
                categoryOrder: ['level'],
                separator: ' ',
                syntax: { type: 'text' },
            };
            fetchMock.mockImplementation((url: string) => {
                let body = connectBody(url);
                if (url.endsWith('/scheme')) {
                    body = {
                        ...(body as Record<string, unknown>),
                        defaultOutputFormat: 'record/wide',
                        hasParts: true,
                        defaultPartOutputFormat: 'record/compact',
                        defaultWholeOutputFormat: 'record/wide',
                        roleFormats: {
                            part: ['compact_line'],
                            whole: ['wide_line', 'wide_line_2019'],
                        },
                    };
                }
                if (url.endsWith('/scheme/formats')) {
                    body = [
                        {
                            ...layout,
                            id: 'record/compact',
                            outputView: 'compact',
                            defaultFor: ['part'],
                            role: 'part',
                        },
                        {
                            ...layout,
                            id: 'record/wide',
                            outputView: 'wide',
                            defaultFor: ['whole'],
                            role: 'whole',
                        },
                        {
                            ...layout,
                            id: 'record/xml',
                            outputView: 'xml',
                            defaultFor: [],
                        },
                    ];
                }
                return Promise.resolve(mockResponse(200, JSON.stringify(body)));
            });
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.load();

            const meta = client.scheme.getSchemeMeta();
            expect(meta.defaultOutputFormat).toBe('record/wide');
            expect(meta.defaultPartOutputFormat).toBe('record/compact');
            expect(meta.defaultWholeOutputFormat).toBe('record/wide');
            const views = [
                {
                    id: 'record/compact',
                    outputView: 'compact',
                    defaultFor: ['part'],
                    role: 'part',
                },
                {
                    id: 'record/wide',
                    outputView: 'wide',
                    defaultFor: ['whole'],
                    role: 'whole',
                },
                { id: 'record/xml', outputView: 'xml', defaultFor: [] },
            ];
            expect(
                meta.formats?.map(({ id, outputView, defaultFor, role }) => ({
                    id,
                    outputView,
                    defaultFor,
                    role,
                })),
            ).toEqual(views);
            expect(
                client.scheme
                    .getScheme()
                    .formats.map(({ id, outputView, defaultFor, role }) => ({
                        id,
                        outputView,
                        defaultFor,
                        role,
                    })),
            ).toEqual(views);
            // A view that states no role reports none rather than a guess.
            expect(meta.formats?.[2]).not.toHaveProperty('role');
            expect(client.scheme.getScheme().formats[2]).not.toHaveProperty(
                'role',
            );
            expect(client.scheme.getScheme().roleFormats).toEqual({
                part: ['compact_line'],
                whole: ['wide_line', 'wide_line_2019'],
            });

            // A caller that edits what it was handed edits its own copy.
            meta.formats?.[0]?.defaultFor?.push('whole');
            expect(
                client.scheme.getSchemeMeta().formats?.[0]?.defaultFor,
            ).toEqual(['part']);
            client.destroy();
        });

        it('resolves role defaults from roleFormats for a scheme whose formats are its outputs', async () => {
            fetchMock.mockImplementation((url: string) => {
                let body = connectBody(url);
                if (url.endsWith('/scheme')) {
                    body = {
                        ...(body as Record<string, unknown>),
                        defaultOutputFormat: 'long',
                        hasParts: true,
                        roleFormats: { part: ['short'], whole: ['long'] },
                    };
                }
                if (url.endsWith('/scheme/formats')) {
                    body = [
                        {
                            id: 'short',
                            surface: 'record',
                            mode: 'inline',
                            categoryOrder: ['level'],
                            separator: ' ',
                            syntax: { type: 'text' },
                        },
                    ];
                }
                return Promise.resolve(mockResponse(200, JSON.stringify(body)));
            });
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.load();

            const meta = client.scheme.getSchemeMeta();
            expect(meta.defaultPartOutputFormat).toBe('short');
            expect(meta.defaultWholeOutputFormat).toBe('long');
            // Nothing is invented for a scheme without surfaces: no view
            // name, no `defaultFor`, which would claim a role default, and no
            // `role`, which only a view states.
            expect(meta.formats?.[0]).not.toHaveProperty('defaultFor');
            expect(meta.formats?.[0]).not.toHaveProperty('outputView');
            expect(meta.formats?.[0]).not.toHaveProperty('role');
            expect(client.scheme.getScheme().formats[0]).not.toHaveProperty(
                'defaultFor',
            );
            expect(client.scheme.getScheme().formats[0]).not.toHaveProperty(
                'outputView',
            );
            expect(client.scheme.getScheme().formats[0]).not.toHaveProperty(
                'role',
            );
            client.destroy();
        });

        it('renders in the first declared format when the scheme names no default', async () => {
            // The contract omits `defaultOutputFormat` for a scheme that names
            // no default and states the first declared format as the rule.
            fetchMock.mockImplementation((url: string) => {
                let body = connectBody(url);
                if (url.endsWith('/scheme')) {
                    const { defaultOutputFormat: _omitted, ...summary } =
                        body as Record<string, unknown>;
                    body = summary;
                }
                if (url.endsWith('/scheme/formats')) {
                    body = ['short', 'long'].map((id) => ({
                        id,
                        surface: 'record',
                        mode: 'inline',
                        categoryOrder: ['level'],
                        separator: ' ',
                        syntax: { type: 'text' },
                    }));
                }
                return Promise.resolve(mockResponse(200, JSON.stringify(body)));
            });
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.load();

            expect(client.scheme.getScheme().defaultOutputFormat).toBe('short');
            client.destroy();
        });

        it('answers the synchronous scheme surface once load() settles', async () => {
            // EzClassifyUI asks these before it renders anything, which is why
            // it awaits load() first.
            mockConnectOk(fetchMock);
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.load();
            expect(client.scheme.getSchemeMeta().id).toBe('levels');
            expect(client.scheme.getSchemeMeta().defaultOutputFormat).toBe(
                'default',
            );
            expect(client.scheme.getSchemeMeta().formats).toEqual([
                {
                    id: 'default',
                    surface: 'marking',
                    mode: 'inline',
                    view: 'default',
                    categoryOrder: [],
                    separator: ' ',
                },
            ]);
            expect(client.scheme.getScheme().formats).toEqual([
                {
                    id: 'default',
                    surface: 'marking',
                    mode: 'inline',
                    view: 'default',
                    categoryOrder: [],
                    separator: ' ',
                    syntax: { type: 'text' },
                },
            ]);
            expect(client.scheme.getScheme().id).toBe('levels');
            expect(client.scheme.listCategories()).toEqual([]);
            client.destroy();
        });

        it('keeps citation, notices, and value encoding in remote concept views', async () => {
            const notice = {
                type: 'handling',
                required: true,
                text: 'Handle with care.',
            };
            fetchMock.mockImplementation((url: string) =>
                Promise.resolve(
                    mockResponse(
                        200,
                        JSON.stringify(
                            url.endsWith('/scheme/concepts')
                                ? [
                                      {
                                          id: 'dated',
                                          name: 'Dated',
                                          views: { default: 'Dated' },
                                          categories: ['date'],
                                          parents: [],
                                          position: 0,
                                          aliases: [],
                                          citation: 'Source section 3',
                                          notices: [notice],
                                          textInput: {
                                              label: 'Date',
                                              encoding: {
                                                  type: 'text',
                                                  maxLength: 8,
                                              },
                                          },
                                      },
                                  ]
                                : connectBody(url),
                        ),
                    ),
                ),
            );
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.load();
            expect(client.scheme.getConceptsInCategory('date')).toMatchObject([
                {
                    citation: 'Source section 3',
                    notices: [notice],
                    textInput: {
                        encoding: { type: 'text', maxLength: 8 },
                    },
                },
            ]);
            client.destroy();
        });

        it('rejects load() when a resource read fails, and holds nothing it did not read', async () => {
            fetchMock.mockImplementation((url: string) =>
                Promise.resolve(
                    url.endsWith('/scheme/concepts')
                        ? mockResponse(
                              500,
                              JSON.stringify({
                                  code: 'INTERNAL',
                                  message: 'boom',
                              }),
                          )
                        : mockResponse(200, JSON.stringify(connectBody(url))),
                ),
            );
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await expect(client.load()).rejects.toThrow(/500/);
            expect(() => client.scheme.getScheme()).toThrow(EzClassifyError);

            // The next load reads only the resource that failed.
            mockConnectOk(fetchMock);
            const sentBefore = fetchMock.mock.calls.length;
            await client.load();
            expect(
                fetchMock.mock.calls.slice(sentBefore).map(([url]) => url),
            ).toEqual([
                'https://api.example.com/v1/ctx/acme-prod/1.0.0/scheme/concepts',
            ]);
            expect(client.scheme.getScheme().id).toBe('levels');
            client.destroy();
        });

        it('declares no guide, so it asks for no guide view', async () => {
            mockConnectOk(fetchMock);
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.load();
            expect(client.guide.listGuideMeta()).toEqual([]);
            await expect(client.guide.buildGuideViews()).resolves.toEqual([]);
            expect(
                fetchMock.mock.calls.some(([url]: [string]) =>
                    String(url).includes('/guide/'),
                ),
            ).toBe(false);
            client.destroy();
        });
    });

    // -----------------------------------------------------------------------
    // 404 / context-not-found distinguishability
    //
    // The client surfaces a 404 via EzClassifyError.status: there is no
    // dedicated ContextNotFoundError subclass. Callers check `err instanceof EzClassifyError && err.status === 404`.
    // -----------------------------------------------------------------------
    describe('404 context-not-found handling', () => {
        it('connectContext() throws EzClassifyError when the description is not found', async () => {
            fetchMock.mockResolvedValue(mockResponse(404, 'Not Found'));
            await expect(
                connectContext({
                    baseUrl: 'https://api.example.com',
                    contextId: 'missing-ctx',
                    contextVersion: '0.1.0',
                }),
            ).rejects.toThrow(EzClassifyError);
        });

        it('connectContext() 404 error carries .status === 404', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Context not found: missing-ctx',
                    }),
                ),
            );
            let caught: EzClassifyError | null = null;
            try {
                await connectContext({
                    baseUrl: 'https://api.example.com',
                    contextId: 'missing-ctx',
                    contextVersion: '0.1.0',
                });
            } catch (e) {
                caught = e as EzClassifyError;
            }
            expect(caught).not.toBeNull();
            expect(caught).toBeInstanceOf(EzClassifyError);
            expect(caught!.status).toBe(404);
        });

        it('op on missing context returns EzClassifyError with status 404', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Context not found',
                    }),
                ),
            );
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'missing-ctx',
                contextVersion: '0.1.0',
            });
            let caught: EzClassifyError | null = null;
            try {
                await c.scheme.process('TEST', {});
            } catch (e) {
                caught = e as EzClassifyError;
            }
            expect(caught).toBeInstanceOf(EzClassifyError);
            expect(caught!.status).toBe(404);
        });

        it('404 error message includes the HTTP method and path', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Context not found',
                    }),
                ),
            );
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'missing-ctx',
                contextVersion: '0.1.0',
            });
            await expect(c.scheme.process('TEST', {})).rejects.toThrow(/POST/);
        });

        it('404 body from the server is exposed on the error', async () => {
            const body = {
                code: 'NOT_FOUND',
                message: 'Context not found: missing-ctx',
            };
            fetchMock.mockResolvedValue(
                mockResponse(404, JSON.stringify(body)),
            );
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'missing-ctx',
                contextVersion: '0.1.0',
            });
            let caught: EzClassifyError | null = null;
            try {
                await c.scheme.process('TEST', {});
            } catch (e) {
                caught = e as EzClassifyError;
            }
            expect(caught).not.toBeNull();
            expect(caught!.body).toEqual(body);
        });

        it('callers can distinguish 404 from other errors via err.status', async () => {
            // Pattern the task calls for: `err instanceof EzClassifyError && err.status === 404`
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Context not found',
                    }),
                ),
            );
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'missing-ctx',
                contextVersion: '0.1.0',
            });
            try {
                await c.scheme.process('TEST', {});
            } catch (e) {
                // This is the canonical caller pattern for distinguishing a missing context
                const isContextNotFound =
                    e instanceof EzClassifyError && e.status === 404;
                expect(isContextNotFound).toBe(true);
                return;
            }
            expect.fail('should have thrown');
        });

        it('connectContext throws EzClassifyError when the server returns 404', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Context not found: missing',
                    }),
                ),
            );
            await expect(
                connectContext({
                    baseUrl: 'https://api.example.com',
                    contextId: 'missing',
                    contextVersion: '1.0.0',
                }),
            ).rejects.toThrow(EzClassifyError);
        });
    });

    // -----------------------------------------------------------------------
    // Version tracking (ping-level)
    // -----------------------------------------------------------------------
    describe('version tracking across calls', () => {
        it('ping() returns engineVersion from /v1/health response', async () => {
            const engineVersion = `${CLIENT_SPEC_VERSION}+test-runtime`;
            fetchMock.mockResolvedValue(
                mockResponse(
                    200,
                    JSON.stringify({
                        status: 'ok',
                        engineVersion,
                    }),
                ),
            );
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            const result = await c.ping();
            expect(result).toEqual({
                engineVersion,
            });
        });

        it('ping() uses unprefixed /v1/health even in context-bound mode', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    200,
                    JSON.stringify({
                        status: 'ok',
                        engineVersion: CLIENT_SPEC_VERSION,
                    }),
                ),
            );
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await c.ping();
            const [url] = fetchMock.mock.calls[0];
            expect(url).toBe('https://api.example.com/v1/health');
        });

        it('version mismatch warning fires exactly once across multiple ping() calls', async () => {
            const healthPayload = JSON.stringify({
                status: 'ok',
                engineVersion: '99.0.0',
            });
            fetchMock.mockResolvedValue(mockResponse(200, healthPayload));
            const warnSpy = vi
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await c.ping();
            await c.ping();
            await c.ping();
            expect(warnSpy).toHaveBeenCalledOnce();
            warnSpy.mockRestore();
        });

        it('no warning when versions match', async () => {
            // Mirror the client's own spec version so this stays correct across
            // version bumps instead of pinning a literal that goes stale.
            fetchMock.mockResolvedValue(
                mockResponse(
                    200,
                    JSON.stringify({
                        status: 'ok',
                        engineVersion: CLIENT_SPEC_VERSION,
                    }),
                ),
            );
            const warnSpy = vi
                .spyOn(console, 'warn')
                .mockImplementation(() => {});
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await c.ping();
            expect(warnSpy).not.toHaveBeenCalled();
            warnSpy.mockRestore();
        });
    });

    describe('teardown', () => {
        it('destroy() drops what the cache is holding', async () => {
            fetchMock.mockImplementation((url: string) =>
                Promise.resolve(
                    mockResponse(
                        200,
                        JSON.stringify(
                            url.includes('/scheme/process')
                                ? {
                                      resolution: {
                                          contextId: 'acme-prod',
                                          resolvedVersion: '1.0.0',
                                          artifacts: [],
                                      },
                                      result: corpusResult(
                                          'ctx-scheme-process.ok',
                                      ),
                                  }
                                : connectBody(url),
                        ),
                    ),
                ),
            );
            const client = await connectContext({
                baseUrl: 'https://api.example.com',
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await client.scheme.process('OPEN');
            expect(client._cache?.size).toBe(1);
            client.destroy();
            expect(client._cache?.size).toBe(0);
        });
    });

    describe('error propagation from context-bound ops', () => {
        it('401 Unauthorized surfaces as EzClassifyError with status 401', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(401, JSON.stringify({ message: 'unauthorized' })),
            );
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            let caught: EzClassifyError | null = null;
            try {
                await c.scheme.process('TEST', {});
            } catch (e) {
                caught = e as EzClassifyError;
            }
            expect(caught).toBeInstanceOf(EzClassifyError);
            expect(caught!.status).toBe(401);
        });

        it('network failure throws EzClassifyError with /Network error/ message', async () => {
            fetchMock.mockRejectedValue(new TypeError('connect ECONNREFUSED'));
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'acme-prod',
                contextVersion: '1.0.0',
            });
            await expect(c.scheme.process('TEST', {})).rejects.toThrow(
                /Network error/,
            );
        });
    });
});
