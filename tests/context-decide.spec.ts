/**
 * Recording a decision on a guide finding.
 *
 * `context.decide` puts one request on the wire per call. The server keeps what
 * it receives, so the client never answers a decision from memory and never
 * sends one a second time when it cannot tell whether the first arrived.
 */
import { describe, expect, it, vi } from 'vitest';
import type {
    DocumentDecisionInput,
    DocumentDecisionResult,
    GuideActor,
} from '@ezclassify/types';
import { EzClassifyClient } from '../src/ezclassify-client';
import { ErrorCodes, EzClassifyError } from '../src/errors';
import { corpusBody, corpusResult } from './contract-fixtures';
import { mockResponse } from './fetch-mock';

const BASE_URL = 'https://api.example.com';
const DECISION_URL = `${BASE_URL}/v1/ctx/records/1.2.3/document/decision`;

const actor: GuideActor = {
    id: 'reviewer-1',
    name: 'A. Reviewer, Program Analyst',
};

const input: DocumentDecisionInput = {
    text: 'OPEN\nThis paragraph is sensitive.',
    documentDate: '2026-12-05',
    actor,
    determination: {
        findingId:
            'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        decision: 'accepted',
    },
};

const projection = {
    profile: 'standard',
    detailsComplete: true,
    omittedFields: [],
    counts: { nominations: 0, evidenceSpans: 0, guideUnits: 0 },
};

/** A decision answer whose report is the recorded audit of the same context. */
function decisionResult(recorded: boolean): DocumentDecisionResult {
    const report = corpusResult<DocumentDecisionResult['report']>(
        'ctx-document-audit.ok',
    );
    return {
        recorded,
        record: {
            decisionDigest:
                'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            decidedAt: '2026-12-05T16:02:11.402Z',
            actor,
            findingId: input.determination.findingId,
            decision: 'accepted',
            guide: {
                id: 'notional-guide',
                kind: 'guide',
                version: '1.0.0',
                name: 'Notional guide',
            },
            rule: {
                artifact: {
                    id: 'notional-guide',
                    kind: 'guide',
                    version: '1.0.0',
                },
                ruleDigest: 'sha256:cccc',
                ruleId: 'rule-1',
            },
            ruleName: 'Notional rule',
            passageText: 'This paragraph is sensitive.',
            passageTruncated: false,
            evidence: [],
            documentDate: '2026-12-05',
            documentDigest: report.documentDigest,
            result: null,
        },
        report,
    };
}

function answer(recorded: boolean): Response {
    return mockResponse(
        200,
        JSON.stringify({
            resolution: {
                contextId: 'records',
                requestedVersion: '1.2.3',
                resolvedVersion: '1.2.3',
                artifacts: [],
            },
            result: decisionResult(recorded),
            responseProjection: projection,
        }),
    );
}

function contexts(): Response {
    return mockResponse(200, JSON.stringify({ contexts: ['records'] }));
}

function denial(): Response {
    return mockResponse(
        404,
        JSON.stringify({ code: 'NOT_FOUND', message: 'Not found.' }),
    );
}

function build(
    fetchImpl: typeof fetch,
    options: { cache?: boolean; token?: () => string } = {},
): EzClassifyClient {
    return new EzClassifyClient(BASE_URL, {
        contextId: 'records',
        contextVersion: '1.2.3',
        ...(options.cache ? {} : { disableCache: true }),
        ...(options.token ? { auth: { token: options.token } } : {}),
        fetchImpl,
    });
}

function decisionCalls(fetchImpl: ReturnType<typeof vi.fn>): unknown[][] {
    return fetchImpl.mock.calls.filter(([url]) => url === DECISION_URL);
}

describe('context.decide', () => {
    it('posts the decision to the decision route and keeps the whole envelope', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(answer(true));

        const result = await build(fetchImpl as unknown as typeof fetch).decide(
            input,
        );

        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [url, init] = fetchImpl.mock.calls[0]!;
        expect(url).toBe(DECISION_URL);
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body as string)).toEqual(input);
        expect(result.result.recorded).toBe(true);
        expect(result.result.record.actor).toEqual(actor);
        expect(result.responseProjection?.profile).toBe('standard');
        expect(result.resolution.resolvedVersion).toBe('1.2.3');
    });

    it('reports a decision the runtime did not keep as not recorded', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(answer(false));

        const result = await build(
            fetchImpl as unknown as typeof fetch,
        ).context.decide(input);

        expect(result.result.recorded).toBe(false);
        expect(result.result.record.decisionDigest).toMatch(/^sha256:/);
    });

    it('sends every decision to the wire, even with the cache on', async () => {
        const fetchImpl = vi.fn().mockImplementation(async () => answer(true));
        const c = build(fetchImpl as unknown as typeof fetch, { cache: true });

        await c.decide(input);
        await c.decide(input);

        expect(decisionCalls(fetchImpl)).toHaveLength(2);
    });

    it('rejects an envelope without projection metadata', async () => {
        const body = JSON.parse(await answer(true).text()) as Record<
            string,
            unknown
        >;
        delete body['responseProjection'];
        const fetchImpl = vi
            .fn()
            .mockResolvedValue(mockResponse(200, JSON.stringify(body)));

        await expect(
            build(fetchImpl as unknown as typeof fetch).decide(input),
        ).rejects.toThrow(/responseProjection is missing/);
    });

    it('keeps the code, detail and status of a decision on an unknown finding', async () => {
        const recorded = corpusBody('ctx-document-decision.unknown-finding');
        const fetchImpl = vi
            .fn()
            .mockResolvedValue(mockResponse(400, JSON.stringify(recorded)));

        const error = await build(fetchImpl as unknown as typeof fetch)
            .decide(input)
            .then(
                () => undefined,
                (caught: unknown) => caught as EzClassifyError,
            );

        expect(error).toBeInstanceOf(EzClassifyError);
        expect(error).toMatchObject({
            status: 400,
            code: 'INVALID_INPUT',
            detail: { reason: 'unknown-finding' },
            body: recorded,
        });
    });

    it('does not send a decision again after a transport failure', async () => {
        const token = vi.fn(() => 'token');
        const fetchImpl = vi.fn().mockResolvedValueOnce(contexts());
        const c = build(fetchImpl as unknown as typeof fetch, { token });
        await c.listContexts();
        fetchImpl.mockRejectedValueOnce(new TypeError('connection reset'));

        const error = await c.decide(input).then(
            () => undefined,
            (caught: unknown) => caught as EzClassifyError,
        );

        expect(error?.code).toBe(ErrorCodes.NETWORK);
        expect(decisionCalls(fetchImpl)).toHaveLength(1);
        expect(token).toHaveBeenCalledTimes(2);
    });

    it('sends a decision again with a fresh credential when the server answered with the constant denial', async () => {
        const token = vi
            .fn<() => string>()
            .mockReturnValueOnce('first')
            .mockReturnValueOnce('first')
            .mockReturnValue('second');
        const fetchImpl = vi.fn().mockResolvedValueOnce(contexts());
        const c = build(fetchImpl as unknown as typeof fetch, { token });
        await c.listContexts();
        fetchImpl.mockResolvedValueOnce(denial());
        fetchImpl.mockResolvedValueOnce(answer(true));

        const result = await c.decide(input);

        expect(result.result.recorded).toBe(true);
        const calls = decisionCalls(fetchImpl);
        expect(calls).toHaveLength(2);
        const bearer = (call: unknown[]) =>
            (call[1] as { headers: Record<string, string> }).headers[
                'Authorization'
            ];
        expect(bearer(calls[0]!)).toBe('Bearer first');
        expect(bearer(calls[1]!)).toBe('Bearer second');
    });

    it('refuses a decision on a client with no Context binding, without a request', async () => {
        const fetchImpl = vi.fn();
        const flat = new EzClassifyClient(BASE_URL, {
            fetchImpl: fetchImpl as unknown as typeof fetch,
        });

        await expect(flat.decide(input)).rejects.toThrow(
            /requires a context-bound client/,
        );
        expect(fetchImpl).not.toHaveBeenCalled();
    });
});
