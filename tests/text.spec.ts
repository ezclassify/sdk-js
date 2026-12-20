import { describe, expect, it, vi } from 'vitest';
import { EzClassifyClient, EzClassifyError, sliceText } from '../src';

describe('UTF-8 byte spans', () => {
    it('reads the exact bytes of accented, astral and combining text', () => {
        const text = 'é🦉e\u0301';
        expect(sliceText(text, { start: 0, end: 2 })).toBe('é');
        expect(sliceText(text, { start: 2, end: 6 })).toBe('🦉');
        expect(sliceText(text, { start: 6, end: 9 })).toBe('e\u0301');
        expect(sliceText(text, { start: 9, end: 9 })).toBe('');
    });
    it('keeps a byte-order mark and applies nested spans to the inner text', () => {
        const nested = sliceText('x\ufeffé🦉', { start: 1, end: 10 });
        expect(nested).toBe('\ufeffé🦉');
        expect(sliceText(nested, { start: 3, end: 5 })).toBe('é');
    });
    it.each([
        [-1, 0],
        [0, 5],
        [1, 1],
        [0, 2],
        [3, 4],
        [4, 0],
        [0, 1.5],
    ])('rejects invalid offsets %d..%d', (start, end) => {
        expect(() => sliceText('🦉', { start, end })).toThrow(EzClassifyError);
    });
    it.each(['a\ud800', '\udc00b'])(
        'rejects malformed document text before sending an audit or decision',
        async (text) => {
            const fetchImpl = vi.fn();
            const c = new EzClassifyClient('https://api.example.com', {
                contextId: 'records',
                fetchImpl,
            });
            const invalid = {
                code: 'INVALID_INPUT',
                detail: { reason: 'invalid-unicode', field: '/text' },
            };
            try {
                expect(() => sliceText(text, { start: 0, end: 0 })).toThrow(
                    expect.objectContaining(invalid),
                );
                await expect(c.audit({ text })).rejects.toMatchObject(invalid);
                await expect(
                    c.decide({
                        text,
                        actor: { id: 'operator', name: 'Reviewer' },
                        determination: {
                            findingId: 'finding',
                            decision: 'accepted',
                        },
                    }),
                ).rejects.toMatchObject(invalid);
                expect(fetchImpl).not.toHaveBeenCalled();
            } finally {
                c.destroy();
            }
        },
    );
});
