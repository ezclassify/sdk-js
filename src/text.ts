import type { TextSpan } from '@ezclassify/types';
import { ErrorCodes, EzClassifyError } from './errors';

/**
 * Reject lone surrogates before UTF-8 encoding replaces them and changes the
 * document digest.
 */
export function assertUnicode(text: string): void {
    if (typeof text === 'string' && /[\uD800-\uDFFF]/u.test(text)) {
        throw new EzClassifyError(
            'Document text is not a valid Unicode scalar sequence.',
            ErrorCodes.INVALID_INPUT,
            { reason: 'invalid-unicode', field: '/text' },
        );
    }
}

/**
 * Read a half-open range of UTF-8 bytes in the exact string the span describes.
 * A nested span can refer to an inner string rather than the full document.
 *
 * @throws {EzClassifyError} For malformed text, out-of-range offsets or offsets
 *   inside a character.
 */
export function sliceText(text: string, span: TextSpan): string {
    assertUnicode(text);
    const { start, end } = span;
    const bytes = new TextEncoder().encode(text);
    const boundary = (offset: number) =>
        Number.isSafeInteger(offset) &&
        offset >= 0 &&
        offset <= bytes.length &&
        (offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80);
    if (!boundary(start) || !boundary(end) || start > end) {
        throw new EzClassifyError(
            'Span must start and end on UTF-8 character boundaries in the supplied text.',
            ErrorCodes.INVALID_INPUT,
        );
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(start, end),
    );
}
