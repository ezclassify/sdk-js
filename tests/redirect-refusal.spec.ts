/**
 * Redirects are never followed.
 *
 * A 307 or 308 repeats the request and its body, so a client that followed one
 * on the decision route would record the same decision twice. These tests run
 * the default transport against a real local server, which is the only way to
 * see whether the transport follows a redirect.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EzClassifyClient } from '../src/ezclassify-client';
import { ErrorCodes, EzClassifyError } from '../src/errors';
import { mockResponse } from './fetch-mock';

const DECISION_PATH = '/v1/ctx/records/1.2.3/document/decision';
const input = {
    text: 'OPEN\nThis paragraph is sensitive.',
    documentDate: '2026-12-05',
    actor: { id: 'reviewer-1', name: 'A. Reviewer' },
    determination: {
        findingId: `sha256:${'a'.repeat(64)}`,
        decision: 'accepted' as const,
    },
};

let server: Server | undefined;

afterEach(async () => {
    vi.restoreAllMocks();
    const open = server;
    server = undefined;
    if (open) await new Promise((done) => open.close(done));
});

/** A runtime that redirects every request, counting what reaches it. */
async function redirectingRuntime(
    status: number,
): Promise<{ url: string; hits: string[] }> {
    const hits: string[] = [];
    server = createServer((req, res) => {
        req.resume();
        hits.push(`${req.method} ${req.url}`);
        res.writeHead(status, { location: '/elsewhere' + req.url });
        res.end();
    });
    await new Promise<void>((ready) => server!.listen(0, '127.0.0.1', ready));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, hits };
}

describe('redirect refusal on the default transport', () => {
    it.each([307, 308])(
        'sends a decision once and rejects when the runtime answers %i',
        async (status) => {
            const { url, hits } = await redirectingRuntime(status);
            const client = new EzClassifyClient(url, {
                contextId: 'records',
                contextVersion: '1.2.3',
                disableCache: true,
            });

            const error = await client.decide(input).then(
                () => undefined,
                (caught: unknown) => caught as EzClassifyError,
            );

            expect(error).toBeInstanceOf(EzClassifyError);
            expect(error).toMatchObject({
                code: ErrorCodes.HTTP,
                status,
                requestPath: DECISION_PATH,
            });
            expect(error?.message).toMatch(/answered with a redirect/);
            expect(hits).toEqual([`POST ${DECISION_PATH}`]);
        },
    );

    it('rejects a redirected read without following it', async () => {
        const { url, hits } = await redirectingRuntime(302);
        const client = new EzClassifyClient(url, { disableCache: true });

        await expect(client.listContexts()).rejects.toMatchObject({
            code: ErrorCodes.HTTP,
            status: 302,
        });
        expect(hits).toHaveLength(1);
    });
});

describe('redirect handling around a supplied fetch', () => {
    it('reports an opaque redirect from a browser transport as an error', async () => {
        const opaque = Object.assign(mockResponse(200, ''), {
            type: 'opaqueredirect',
            status: 0,
        });
        const fetchImpl = vi.fn().mockResolvedValue(opaque);
        const client = new EzClassifyClient('https://api.example.com', {
            contextId: 'records',
            contextVersion: '1.2.3',
            disableCache: true,
            fetchImpl: fetchImpl as unknown as typeof fetch,
        });

        await expect(client.decide(input)).rejects.toThrow(
            /answered with a redirect/,
        );
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('passes the caller its own request options without a redirect mode', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(mockResponse(307, ''));
        const client = new EzClassifyClient('https://api.example.com', {
            contextId: 'records',
            contextVersion: '1.2.3',
            disableCache: true,
            fetchImpl: fetchImpl as unknown as typeof fetch,
        });

        await expect(client.decide(input)).rejects.toMatchObject({
            status: 307,
        });
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(fetchImpl.mock.calls[0]![1]).not.toHaveProperty('redirect');
    });
});
