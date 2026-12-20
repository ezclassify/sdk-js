/**
 * Failure classification.
 *
 * Covers the code each client-originated failure carries, which failures are
 * allowed to open the circuit breaker, and the discrimination between a 404
 * that means "absent" and a 404 that means "the request never reached the
 * router".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EzClassifyClient } from '../src/ezclassify-client';
import { EzClassifyError, ErrorCodes, isDenialShapedBody } from '../src/errors';
import { mockResponse, stubFetch } from './fetch-mock';

const BASE_URL = 'https://api.example.com';

/**
 * A fetch that never settles until its request is aborted. It rejects on an
 * already-aborted signal too, which is what a conforming fetch does and what
 * the client relies on when the caller aborts before the request goes out.
 */
function hangingFetch(_url: string, init: RequestInit): Promise<Response> {
    return new Promise((_resolve, reject) => {
        const signal = init.signal;
        if (!signal) return;
        const fail = (): void =>
            reject(new DOMException('aborted', 'AbortError'));
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
    });
}

async function grab(fn: () => Promise<unknown>): Promise<EzClassifyError> {
    try {
        await fn();
    } catch (e) {
        if (e instanceof EzClassifyError) return e;
        throw e;
    }
    throw new Error('expected a rejection');
}

// ---------------------------------------------------------------------------
// isDenialShapedBody
// ---------------------------------------------------------------------------
describe('isDenialShapedBody', () => {
    it('matches the constant denial body', () => {
        expect(
            isDenialShapedBody({ code: 'NOT_FOUND', message: 'Not found.' }),
        ).toBe(true);
    });

    it('rejects a not-found body that names the missing thing', () => {
        expect(
            isDenialShapedBody({
                code: 'NOT_FOUND',
                message: 'Not found.',
                detail: { resource: { kind: 'scheme', id: 'scheme-a' } },
            }),
        ).toBe(false);
    });

    it('rejects a different error value', () => {
        expect(
            isDenialShapedBody({ code: 'NOT_FOUND', message: 'Forbidden.' }),
        ).toBe(false);
    });

    it('rejects a non-object body', () => {
        expect(isDenialShapedBody('Not found.')).toBe(false);
        expect(isDenialShapedBody(null)).toBe(false);
        expect(isDenialShapedBody(undefined)).toBe(false);
        expect(
            isDenialShapedBody([{ code: 'NOT_FOUND', message: 'Not found.' }]),
        ).toBe(false);
    });
});

describe('failure classification', () => {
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

    function client(
        options?: ConstructorParameters<typeof EzClassifyClient>[1],
    ): EzClassifyClient {
        return new EzClassifyClient(BASE_URL, {
            contextId: 'test-context',
            contextVersion: '1.0.0',
            disableCache: true,
            ...options,
        });
    }

    // -----------------------------------------------------------------------
    // Transport
    // -----------------------------------------------------------------------
    describe('timeout', () => {
        it('carries TIMEOUT, not the transport code', async () => {
            const c = client({ timeout: 10, fetchImpl: hangingFetch });
            const pending = grab(() => c._request('GET', '/v1/ctx'));
            await vi.advanceTimersByTimeAsync(20);
            const err = await pending;
            expect(err.code).toBe(ErrorCodes.TIMEOUT);
            expect(err.message).toMatch(/timed out after 10ms/);
            expect(err.status).toBeUndefined();
        });
    });

    describe('external abort', () => {
        it('carries ABORTED', async () => {
            const c = client({ fetchImpl: hangingFetch });
            const controller = new AbortController();
            const pending = grab(() =>
                c.scheme.process('X', { signal: controller.signal }),
            );
            controller.abort();
            const err = await pending;
            expect(err.code).toBe(ErrorCodes.ABORTED);
            expect(err.message).toMatch(/Request aborted/);
        });
    });

    describe('a deadline carried on a signal', () => {
        it('is a timeout, not the caller aborting', async () => {
            const c = client({ fetchImpl: hangingFetch });
            const deadline = new AbortController();
            const pending = grab(() =>
                c.scheme.process('X', { signal: deadline.signal }),
            );
            deadline.abort(
                new DOMException('The operation timed out.', 'TimeoutError'),
            );

            const err = await pending;
            expect(err.code).toBe(ErrorCodes.TIMEOUT);
            expect(err.message).toMatch(/timed out/);
        });

        it("is a timeout on ping()'s own health probe", async () => {
            // ping() gives the probe an AbortSignal.timeout(5_000). Fake
            // timers do not drive that signal, so the deadline is stood in for
            // by a controller aborting the same way the real one does.
            const deadline = new AbortController();
            const timeoutSignal = vi
                .spyOn(AbortSignal, 'timeout')
                .mockReturnValue(deadline.signal);

            const pending = grab(() =>
                client({ fetchImpl: hangingFetch }).ping(),
            );
            deadline.abort(
                new DOMException('The operation timed out.', 'TimeoutError'),
            );

            const err = await pending;
            expect(err.code).toBe(ErrorCodes.TIMEOUT);
            timeoutSignal.mockRestore();
        });
    });

    describe('transport failure', () => {
        it('carries NETWORK', async () => {
            fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe(ErrorCodes.NETWORK);
        });
    });

    // -----------------------------------------------------------------------
    // Non-2xx
    // -----------------------------------------------------------------------
    describe('non-2xx responses', () => {
        it('keeps the code the server put in the body', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    409,
                    JSON.stringify({
                        code: 'SCHEME_CONFLICT',
                        message: 'clash',
                    }),
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe('SCHEME_CONFLICT');
        });

        it('falls back to HTTP when the body carries no code', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(500, JSON.stringify({ message: 'boom' })),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe(ErrorCodes.HTTP);
            expect(err.status).toBe(500);
        });

        it('carries WORK_LIMIT and the limit the call reached on a work-ceiling 413', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    413,
                    JSON.stringify({
                        code: 'WORK_LIMIT',
                        detail: { limit: 'sweep' },
                        message:
                            'The operation reached its "sweep" work limit before it finished, so it gives no answer.',
                    }),
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.status).toBe(413);
            expect(err.code).toBe(ErrorCodes.WORK_LIMIT);
            expect(err.workLimit).toBe('sweep');
        });

        it('names no work limit when the 413 detail names none', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    413,
                    JSON.stringify({ code: 'WORK_LIMIT', message: 'too much' }),
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe(ErrorCodes.WORK_LIMIT);
            expect(err.workLimit).toBeUndefined();
        });

        it('carries BODY_LIMIT on a body-size 413, with no work limit', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    413,
                    JSON.stringify({
                        code: 'BODY_LIMIT',
                        message: 'too large',
                    }),
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe(ErrorCodes.BODY_LIMIT);
            expect(err.workLimit).toBeUndefined();
        });

        it('carries UNAVAILABLE and the wait on a 503', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    503,
                    JSON.stringify({
                        message: 'The service is busy; retry shortly.',
                    }),
                    { 'Retry-After': '2' },
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe(ErrorCodes.UNAVAILABLE);
            expect(err.retryAfter).toBe(2);
        });

        it('reads a 503 wait from the header only, never the body', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    503,
                    JSON.stringify({ message: 'busy', retryAfter: 9 }),
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe(ErrorCodes.UNAVAILABLE);
            expect(err.retryAfter).toBeUndefined();
        });

        it('carries TIMEOUT on a 504, apart from the client TIMEOUT', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    504,
                    JSON.stringify({ message: 'Request timed out' }),
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.code).toBe(ErrorCodes.TIMEOUT);
            expect(err.status).toBe(504);
        });

        it('quotes a short unstructured body in the message', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(502, 'upstream refused the connection'),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.message).toBe(
                'API error 502 from GET /v1/ctx: upstream refused the connection',
            );
        });

        // An exception message travels further than the response did, so a
        // long body stays out of it.
        it('truncates a long unstructured body and points at the parsed one', async () => {
            const body = 'x'.repeat(5_000);
            fetchMock.mockResolvedValue(mockResponse(502, body));
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.message.length).toBeLessThan(300);
            expect(err.message).toContain(
                '[body truncated, see EzClassifyError.body]',
            );
            // Nothing is lost: the parsed body still carries all of it.
            expect(err.body).toBe(body);
        });

        it('reserves INVALID_INPUT for genuine input validation', () => {
            expect(
                () => new EzClassifyClient(BASE_URL, { timeout: 0 }),
            ).toThrow(
                expect.objectContaining({ code: ErrorCodes.INVALID_INPUT }),
            );
        });

        it('carries NOT_LOADED on a synchronous read before load()', () => {
            const unloaded = new EzClassifyClient(BASE_URL);
            expect(() => unloaded.scheme.getScheme()).toThrow(
                expect.objectContaining({ code: ErrorCodes.NOT_LOADED }),
            );
        });
    });

    // -----------------------------------------------------------------------
    // A 2xx the contract does not allow
    // -----------------------------------------------------------------------
    describe('malformed success', () => {
        it.each([
            ['an empty body', ''],
            ['a body that is not JSON', '<html>gateway</html>'],
        ])(
            'carries MALFORMED_RESPONSE for %s, not the caller-input code',
            async (_name, body) => {
                fetchMock.mockResolvedValue(mockResponse(200, body));
                const err = await grab(() =>
                    client()._request('GET', '/v1/ctx'),
                );
                expect(err.code).toBe(ErrorCodes.MALFORMED_RESPONSE);
                expect(err.message).toContain('GET /v1/ctx');
                expect(err.status).toBeUndefined();
            },
        );
    });

    // -----------------------------------------------------------------------
    // Denial-shaped 404
    // -----------------------------------------------------------------------
    describe('denial-shaped 404', () => {
        it('is flagged possiblyUnauthenticated when a token is configured', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Not found.',
                    }),
                ),
            );
            const err = await grab(() =>
                client({ auth: { token: 'token' } })._request('GET', '/v1/ctx'),
            );
            expect(err.possiblyUnauthenticated).toBe(true);
            expect(err.status).toBe(404);
        });

        it('says to check the credentials before blaming the route', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Not found.',
                    }),
                ),
            );
            const err = await grab(() =>
                client({ auth: { token: 'token' } })._request('GET', '/v1/ctx'),
            );
            expect(err.code).toBe(ErrorCodes.NOT_FOUND);
            expect(err.body).toEqual({
                code: 'NOT_FOUND',
                message: 'Not found.',
            });
            expect(err.message).toBe(
                'API error 404 from GET /v1/ctx: Not found. This deployment answers ' +
                    'unauthenticated requests with a constant not-found response, so check the ' +
                    'caller credentials before assuming the route or resource is missing.',
            );
        });

        it('is flagged when the caller supplied the Authorization header itself', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Not found.',
                    }),
                ),
            );
            const err = await grab(() =>
                client({ headers: { Authorization: 'Bearer own' } })._request(
                    'GET',
                    '/v1/ctx',
                ),
            );
            expect(err.possiblyUnauthenticated).toBe(true);
        });

        it('is not flagged when no caller credential is in play', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Not found.',
                    }),
                ),
            );
            const err = await grab(() => client()._request('GET', '/v1/ctx'));
            expect(err.possiblyUnauthenticated).toBeUndefined();
        });

        it('is not flagged for a 404 that names the missing resource', async () => {
            fetchMock.mockResolvedValue(
                mockResponse(
                    404,
                    JSON.stringify({
                        code: 'NOT_FOUND',
                        message: 'Not found.',
                        detail: {
                            resource: { kind: 'scheme', id: 'scheme-a' },
                        },
                    }),
                ),
            );
            const err = await grab(() =>
                client({ auth: { token: 'token' } })._request('GET', '/v1/ctx'),
            );
            expect(err.possiblyUnauthenticated).toBeUndefined();
            expect(err.detail?.resource).toEqual({
                kind: 'scheme',
                id: 'scheme-a',
            });
            expect(err.message).toBe(
                'API error 404 from GET /v1/ctx: Not found.',
            );
        });
    });
});
