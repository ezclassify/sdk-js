import { describe, expect, it, vi } from 'vitest';
import { EzClassifyClient } from '../src';
import { mockResponse } from './fetch-mock';
import { CLIENT_SPEC_VERSION } from '../src/spec-version';

const health = {
    status: 'ok',
    engineVersion: '1.0.0',
    openapiVersion: CLIENT_SPEC_VERSION,
    abiVersion: 'v1',
};

describe('HTTP response metadata', () => {
    it('reports each request id and retains a refusal on its own error', async () => {
        const onResponse = vi.fn();
        const refusal = {
            code: 'WORK_LIMIT',
            message: 'Operation too large.',
            detail: { limit: 'sweep' },
        };
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce(
                mockResponse(200, JSON.stringify(health), {
                    'x-request-id': 'first',
                }),
            )
            .mockResolvedValueOnce(
                mockResponse(413, JSON.stringify(refusal), {
                    'X-Request-Id': 'second',
                }),
            );
        const c = new EzClassifyClient('https://api.example.com', {
            onResponse,
            fetchImpl,
        });
        try {
            await expect(c.ping()).resolves.toEqual({
                engineVersion: health.engineVersion,
            });
            await expect(c.ping()).rejects.toMatchObject({
                requestId: 'second',
                status: 413,
                body: refusal,
                code: 'WORK_LIMIT',
                detail: refusal.detail,
                workLimit: 'sweep',
            });
            expect(onResponse.mock.calls).toEqual([
                [
                    {
                        requestId: 'first',
                        method: 'GET',
                        path: '/v1/health',
                        status: 200,
                    },
                ],
                [
                    {
                        requestId: 'second',
                        method: 'GET',
                        path: '/v1/health',
                        status: 413,
                    },
                ],
            ]);
        } finally {
            c.destroy();
        }
    });
    it('keeps the request id when the response body cannot be decoded', async () => {
        const c = new EzClassifyClient('https://api.example.com', {
            fetchImpl: async () =>
                mockResponse(200, '{}', { 'X-Request-Id': 'broken' }),
        });
        try {
            await expect(c.ping()).rejects.toMatchObject({
                code: 'MALFORMED_RESPONSE',
                requestId: 'broken',
            });
        } finally {
            c.destroy();
        }
    });
    it('preserves an unfamiliar service code and detail even if the response observer throws', async () => {
        const body = {
            code: 'SCHEDULING_CONFLICT',
            message: 'Try later.',
            detail: { reason: 'future-reason' },
        };
        const c = new EzClassifyClient('https://api.example.com', {
            fetchImpl: async () => mockResponse(409, JSON.stringify(body)),
            onResponse: () => {
                throw new Error('observer failed');
            },
        });
        try {
            await expect(c.ping()).rejects.toMatchObject({
                code: body.code,
                detail: body.detail,
                status: 409,
            });
        } finally {
            c.destroy();
        }
    });
});
