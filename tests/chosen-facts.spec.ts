import { describe, it, expect } from 'vitest';
import type { Assertion } from '@ezclassify/types';
import { readScenarioCases } from '@ezclassify/conformance-server';
import { EzClassifyClient } from '../src/ezclassify-client';
import type { WireCase } from './wire-corpus';
import { ReplayTransport, REPLAY_BASE_URL } from './wire-replay-transport';

const scenario = {
    byId: new Map<string, WireCase>(
        readScenarioCases('cedar-valley').map((entry) => [entry.id, entry]),
    ),
};

/** Every fact a Cedar Valley author picked for a complex marking, no text. */
const COMPLEX = 'process.authored-complex';
/** The level of that marking alone. */
const LEVEL_ONLY = 'process.authored-confidential';

function recorded(caseId: string): WireCase {
    const entry = scenario.byId.get(caseId);
    if (!entry) throw new Error(`the scenario records no case ${caseId}`);
    return entry;
}

function recordedFacts(caseId: string): Assertion[] {
    return (recorded(caseId).request.body as { assertions: Assertion[] })
        .assertions;
}

function recordedResult(caseId: string): unknown {
    return (recorded(caseId).response.body as { result: unknown }).result;
}

/** A client pinned to the scenario's Context, so its cache is on. */
function client(fetchImpl: typeof fetch): EzClassifyClient {
    return new EzClassifyClient(REPLAY_BASE_URL, {
        contextId: 'cedar-valley',
        contextToken: 'conformance-context-carrier',
        contextVersion: '1.0.0',
        fetchImpl,
    });
}

const facts = recordedFacts(COMPLEX);
/** The level and the sensitive content, handed in as the marking. */
const marking = facts.slice(0, 3);
/** The schools, the recipient and the handling, chosen elsewhere. */
const chosen = facts.slice(3);

describe('process with facts and the facts already chosen', () => {
    it('processes an empty text marking with chosen assertions', async () => {
        const transport = new ReplayTransport(scenario, [COMPLEX]);
        const c = client(transport.fetch);
        try {
            const answer = await c.scheme.process('', {
                assertions: facts,
                outputFormat: 'long',
            });
            expect(answer).toEqual(recordedResult(COMPLEX));
        } finally {
            c.destroy();
        }
        transport.assertEveryCaseEmitted();
    });

    it('sends a fact both lists state once, as the marking states it', async () => {
        const restated: Assertion = { ...marking[0], source: 'user' };
        const requests: unknown[] = [];
        const c = client(async (_url, init) => {
            requests.push(JSON.parse(String(init?.body)));
            return Response.json(recorded(COMPLEX).response.body);
        });
        try {
            const answer = await c.scheme.process(marking, {
                assertions: [restated, ...chosen],
                outputFormat: 'long',
            });
            expect(answer).toEqual(recordedResult(COMPLEX));
        } finally {
            c.destroy();
        }
        expect(requests).toEqual([{ assertions: facts, outputFormat: 'long' }]);
    });

    it('caches the marking alone and the marking with chosen facts apart', async () => {
        const level = recordedFacts(LEVEL_ONLY);
        expect(level).toEqual(facts.slice(0, 1));
        const transport = new ReplayTransport(scenario, [LEVEL_ONLY, COMPLEX], {
            repeatable: true,
        });
        const c = client(transport.fetch);
        try {
            const alone = await c.scheme.process('', {
                assertions: level,
                outputFormat: 'long',
            });
            const withChosen = await c.scheme.process('', {
                assertions: facts,
                outputFormat: 'long',
            });
            expect(alone).toEqual(recordedResult(LEVEL_ONLY));
            expect(withChosen).toEqual(recordedResult(COMPLEX));

            // Each request asked again is answered from the cache.
            await c.scheme.process('', {
                assertions: level,
                outputFormat: 'long',
            });
            await c.scheme.process('', {
                assertions: facts,
                outputFormat: 'long',
            });
        } finally {
            c.destroy();
        }
        expect(transport.countFor(LEVEL_ONLY)).toBe(1);
        expect(transport.countFor(COMPLEX)).toBe(1);
    });
});
