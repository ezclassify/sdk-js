/**
 * Answers that cross a composition move, ordered by hand: what the client
 * installs, what it reads again, and when the synchronous reads answer.
 *
 * The transport answers from the recorded corpus and stamps every answer with
 * the composition `state` names when the answer is sent, so a request held at
 * the gate is answered with whatever composition is current when it is let go.
 * A `latest` path is answered from the recording at `1.0.0`.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EzClassifyClient } from '../src/ezclassify-client';
import { ErrorCodes } from '../src/errors';

const here = dirname(fileURLToPath(import.meta.url));
const recorded = (
    JSON.parse(
        readFileSync(
            resolve(here, '../vendor/spec/wire/v1/corpus.json'),
            'utf8',
        ),
    ) as {
        cases: Array<{
            request: { method: string; path: string };
            response: { status: number; body: unknown };
        }>;
    }
).cases.filter((entry) => entry.response.status === 200);

const BASE = 'https://replay.invalid';

/** A transport whose answers name `state.composition` when they are sent. */
function transport() {
    const state = { composition: 'first', name: 'OLD' };
    const sent: string[] = [];
    const held: Array<{ path: string; release: () => void }> = [];
    let gate: (path: string) => boolean = () => false;
    const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const path = `${url.pathname}${url.search}`.replace(
            '/ez-full/latest',
            '/ez-full/1.0.0',
        );
        const method = init?.method ?? 'GET';
        sent.push(`${method} ${path}`);
        const entry =
            recorded.find(
                (c) => c.request.method === method && c.request.path === path,
            ) ??
            recorded.find(
                (c) =>
                    c.request.method === method &&
                    c.request.path.split('?')[0] === path.split('?')[0],
            );
        if (!entry) throw new Error(`nothing recorded for ${method} ${path}`);
        // The body is the composition current when the request was sent; the
        // header names the one current when the answer goes out.
        const name = state.name;
        if (gate(path)) {
            await new Promise<void>((release) => held.push({ path, release }));
        }
        const body = structuredClone(entry.response.body) as Record<
            string,
            unknown
        >;
        if (url.pathname.endsWith('/scheme')) body['name'] = name;
        return new Response(JSON.stringify(body), {
            status: 200,
            headers: {
                'content-type': 'application/json',
                'x-ezclassify-resolved-composition': state.composition,
                'x-ezclassify-resolved-version': '1.0.0',
            },
        });
    };
    return {
        state,
        sent,
        fetchImpl,
        holdWhere(predicate: (path: string) => boolean) {
            gate = predicate;
        },
        async untilHeld(count: number) {
            for (let turn = 0; turn < 200 && held.length < count; turn += 1) {
                await new Promise<void>((done) => setImmediate(done));
            }
            expect(held.length).toBe(count);
        },
        release() {
            gate = () => false;
            for (const request of held.splice(0)) request.release();
        },
        count(fragment: string) {
            return sent.filter((line) => line.endsWith(fragment)).length;
        },
    };
}

function client(
    fetchImpl: typeof fetch,
    contextVersion = '1.0.0',
): EzClassifyClient {
    return new EzClassifyClient(BASE, {
        contextId: 'ez-full',
        contextVersion,
        fetchImpl,
    });
}

/** Move the composition and have an operation's answer report it. */
async function move(
    wire: ReturnType<typeof transport>,
    c: EzClassifyClient,
): Promise<void> {
    wire.state.composition = 'second';
    wire.state.name = 'NEW';
    await c.scheme.suggest('');
}

describe('reads that cross a composition move', () => {
    it('never let a profile read the move overtook replace the newer profile', async () => {
        const wire = transport();
        const c = client(wire.fetchImpl);
        await c.describeContext();

        wire.holdWhere((path) => path.includes('/scheme'));
        const overtaken = c.scheme.fetchProfile();
        await wire.untilHeld(6);
        wire.holdWhere(() => false);

        await move(wire, c);
        await c.load();
        expect(c.scheme.getScheme().name).toBe('NEW');

        wire.release();
        expect((await overtaken).name).toBe('OLD');
        // The late answers were delivered, and nothing of them was held.
        expect(c.scheme.getScheme().name).toBe('NEW');
        await c.load();
        expect(c.scheme.getScheme().name).toBe('NEW');
    });

    it('reads the description again when the one a caller joined was overtaken', async () => {
        const wire = transport();
        const c = client(wire.fetchImpl, 'latest');
        // An answer records the first composition, so the next can move it.
        await c.scheme.process('OPEN');

        wire.holdWhere((path) => path === '/v1/ctx/ez-full/1.0.0');
        const reading = c.scheme.fetchProfile();
        await wire.untilHeld(1);
        wire.holdWhere(() => false);

        await move(wire, c);
        wire.release();
        await reading;

        // The first description was answered after the move another answer
        // reported, so it was not held, and the profile was read only after
        // a description that is.
        expect(wire.count('GET /v1/ctx/ez-full/1.0.0')).toBe(2);
        expect(c._contextDescription).not.toBeNull();
    });

    it('holds the guide metadata whose own view reported the move', async () => {
        const wire = transport();
        const c = client(wire.fetchImpl);
        const { guides } = await c.describeContext();

        wire.state.composition = 'second';
        await c.guide._loadGuideMeta(guides[0]!);

        expect(c.guide._holdsGuideMeta(guides[0]!.id)).toBe(true);
    });
});

describe('the synchronous reads', () => {
    it('answer only once load() has settled, and again only after a move is reloaded', async () => {
        const wire = transport();
        const c = client(wire.fetchImpl);

        await c.scheme.fetchProfile();
        expect(() => c.scheme.getScheme()).toThrow(
            expect.objectContaining({ code: ErrorCodes.NOT_LOADED }),
        );

        await c.load();
        expect(c.scheme.getSchemeMeta().id).toBeTruthy();
        expect(c.guide.listGuideMeta().length).toBeGreaterThan(0);

        await move(wire, c);
        expect(() => c.scheme.getSchemeMeta()).toThrow(
            expect.objectContaining({ code: ErrorCodes.NOT_LOADED }),
        );
        expect(() => c.guide.listGuideMeta()).toThrow(
            expect.objectContaining({ code: ErrorCodes.NOT_LOADED }),
        );

        await c.load();
        expect(c.scheme.getSchemeMeta().id).toBeTruthy();
    });
});
