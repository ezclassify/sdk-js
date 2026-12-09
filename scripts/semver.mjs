/**
 * Semantic Versioning 2.0.0 parsing and precedence, as far as the dependency
 * age gate needs them: decide whether one published version sorts at or past
 * another. Build metadata is accepted and ignored, as the specification says.
 *
 * @module
 */

const IDENTIFIER = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(
    `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)` +
        `(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?` +
        `(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

/** A parsed version, or null when `text` is not a valid semantic version. */
export function parseSemver(text) {
    if (typeof text !== 'string') return null;
    const match = SEMVER.exec(text);
    if (match === null) return null;
    return {
        core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
        prerelease: match[4] === undefined ? null : match[4].split('.'),
    };
}

const sign = (difference) => (difference < 0 ? -1 : difference > 0 ? 1 : 0);

/** Negative, zero or positive as `a` sorts before, with or after `b`. */
export function compareSemver(a, b) {
    for (let index = 0; index < 3; index += 1) {
        const order = sign(a.core[index] - b.core[index]);
        if (order !== 0) return order;
    }
    if (a.prerelease === null || b.prerelease === null) {
        return (
            (a.prerelease === null ? 1 : 0) - (b.prerelease === null ? 1 : 0)
        );
    }
    const shared = Math.min(a.prerelease.length, b.prerelease.length);
    for (let index = 0; index < shared; index += 1) {
        const left = a.prerelease[index];
        const right = b.prerelease[index];
        const leftNumeric = /^\d+$/.test(left);
        const rightNumeric = /^\d+$/.test(right);
        if (leftNumeric && rightNumeric) {
            const order = sign(BigInt(left) - BigInt(right));
            if (order !== 0) return order;
        } else if (leftNumeric !== rightNumeric) {
            return leftNumeric ? -1 : 1;
        } else if (left !== right) {
            return left < right ? -1 : 1;
        }
    }
    return sign(a.prerelease.length - b.prerelease.length);
}
