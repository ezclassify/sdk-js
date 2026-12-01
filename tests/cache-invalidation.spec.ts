/**
 * The composition rule, beyond what the plans in the shared contract measure:
 * the drop happens at once and waits for no read, a read that was in flight
 * across the move is never held, and the resolved version on its own drops
 * nothing.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connectContext } from '../src/connect';
import { EzClassifyError } from '../src/errors';
import type { EzClassifyClient } from '../src/ezclassify-client';
import { loadWireCorpus } from './wire-corpus';
import { PLAN_BASE_URL, PlanTransport } from './cache-plan-transport';

const corpus = loadWireCorpus();
const DENIAL = 'denial.context-without-carrier';
const PROCESS = 'ctx-scheme-process.ok';
const DESCRIBE = 'ctx-describe.ok';
const CONCEPTS = 'ctx-scheme-concepts.full';
const SUMMARY = 'ctx-scheme-summary.full';
const RULES = 'ctx-access-rules.ok';

/** A composition no recorded response names. */
const MOVED =
    '5d8a3f1e9c2b7046a1e8d3c5b9f2e7a4c6d1b8e3f5a7c9d2e4b6f8a1c3e5d7b9';

/** The composition the recorded `ez-full` responses name. */
const RECORDED = corpus.byId.get(PROCESS)?.response.headers[
    'x-ezclassify-resolved-composition'
] as string;

describe('a moved composition', () => {
    let transport: PlanTransport;
    let client: EzClassifyClient;

    beforeEach(async () => {
        transport = new PlanTransport(corpus, DENIAL, {
            kind: 'versioned',
            version: 'latest',
        });
        client = await connectContext({
            baseUrl: PLAN_BASE_URL,
            contextId: 'ez-full',
            contextToken: 'conformance-context-carrier',
            contextVersion: 'latest',
            fetchImpl: transport.fetch,
        });
        transport.mark();
    });

    afterEach(() => {
        client.destroy();
    });

    it('drops held state at once, while a read it started is still on the wire', async () => {
        await client.load();
        await client.scheme.process('OPEN');
        transport.moveComposition(MOVED, '1.0.1');
        await client.scheme.suggest('');

        // Hold the next description read so nothing can be reloaded yet.
        transport.gate(DESCRIBE);
        const reloading = client.load();
        await transport.untilHeld(DESCRIBE);

        expect(() => client.scheme.getScheme()).toThrow(EzClassifyError);
        expect(() => client.guide.listGuideMeta()).toThrow(EzClassifyError);
        await client.scheme.process('OPEN');
        expect(transport.countFor(PROCESS)).toBe(2);

        transport.release(DESCRIBE);
        await reloading;
        expect(client.scheme.getScheme().id).toBeDefined();
        expect(transport.latestFor(SUMMARY)).toBeDefined();
    });

    it('never holds a resource read that was in flight when the composition moved', async () => {
        transport.gate(CONCEPTS);
        const reading = client.scheme.fetchProfile();
        await transport.untilHeld(CONCEPTS);

        transport.moveComposition(MOVED, undefined);
        await client.scheme.suggest('');
        transport.release(CONCEPTS);
        // The caller still gets its answer.
        await expect(reading).resolves.toBeDefined();

        expect(() => client.scheme.getScheme()).toThrow(EzClassifyError);
        await client.scheme.fetchProfile();
        expect(transport.countFor(CONCEPTS)).toBe(2);
        expect(transport.countFor(SUMMARY)).toBe(2);
    });

    it('files the access rule list whose answer reported the move', async () => {
        transport.moveComposition(MOVED, '1.0.1');
        await client.access.describeAllAccessRules();
        await client.access.describeAllAccessRules();
        expect(transport.countFor(RULES)).toBe(1);
    });

    it('drops nothing when only the resolved version moves', async () => {
        await client.load();
        await client.scheme.process('OPEN');
        transport.moveComposition(RECORDED, '1.0.1');
        await client.scheme.suggest('');

        await client.scheme.process('OPEN');
        expect(transport.countFor(PROCESS)).toBe(1);
        expect(client.scheme.getScheme().id).toBeDefined();
        expect(transport.countFor(DESCRIBE)).toBe(0);
    });
});
