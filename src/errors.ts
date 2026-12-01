import type { RecognitionLimit } from '@ezclassify/types';

/**
 * String constants for the error codes an `EzClassifyError` carries.
 *
 * The client raises some on its own: a failed transport, a timeout, an abort, a
 * malformed answer, a read before `load()` has settled. A non-2xx response
 * keeps whatever `code` the server put in the body, and the server codes a
 * caller branches on (`INVALID_INPUT`, `BODY_LIMIT`, `WORK_LIMIT`) are named
 * here too. A body with no code is reported as `SERVICE_UNAVAILABLE` for a 503,
 * `GATEWAY_TIMEOUT` for a 504 and {@link ErrorCodes.HTTP} otherwise, where the
 * numeric `status` is the discriminant. The client raises `INVALID_INPUT` only
 * for genuine input and usage validation, so neither a transport failure nor a
 * server answer the contract does not allow wears it.
 */
export const ErrorCodes = {
    /** A bad argument or a missing prerequisite on the caller's side. */
    INVALID_INPUT: 'INVALID_INPUT',
    /**
     * A 2xx response the contract does not allow: an empty or non-JSON body, or
     * one missing a member the contract requires. It is never cached.
     */
    MALFORMED_RESPONSE: 'MALFORMED_RESPONSE',
    /** The request never completed: connection refused, DNS failure, CORS block. */
    NETWORK: 'NETWORK',
    /** The client's own per-request deadline elapsed before the response. */
    TIMEOUT: 'TIMEOUT',
    /** A caller-supplied `AbortSignal` canceled the request. */
    ABORTED: 'ABORTED',
    /** A non-2xx response whose body carried no code of its own. */
    HTTP: 'HTTP',
    /**
     * A synchronous read, such as `scheme.getScheme()` or
     * `guide.listGuideMeta()`, before the client's `load()` has settled, or
     * after an answer named a different composition and before the next
     * `load()` settles. Call `load()` and read again.
     */
    NOT_LOADED: 'NOT_LOADED',
    /**
     * 413: the request body is over the deployment's size limit. Send less,
     * such as fewer entries or a shorter document.
     */
    BODY_LIMIT: 'BODY_LIMIT',
    /**
     * 413: the call reached the deployment's work ceiling, so it gives no
     * answer rather than a partial one. `workLimit` names the limit when the
     * server reported it. The same request gets the same answer.
     */
    WORK_LIMIT: 'WORK_LIMIT',
    /**
     * 503: the server cannot answer right now, because it is handling as many
     * requests as the deployment allows or a source the Context resolves from
     * is unavailable. `retryAfter` carries the wait when the server named one.
     * `load()` also reports it when the Context's composition moved under every
     * attempt to load it.
     */
    SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
    /**
     * 504: the request ran past the deployment's own time limit for one
     * request. This is the server's limit; the client's `timeout` is
     * `TIMEOUT`.
     */
    GATEWAY_TIMEOUT: 'GATEWAY_TIMEOUT',
} as const;

/** Stable machine-readable error code returned by the client or server. */
export type ErrorCode = string;

/**
 * The code a failed response is reported under when its body names none.
 *
 * The 503 and 504 envelopes carry no code of their own, and a caller deciding
 * whether to wait and retry should not have to read a status to do it.
 */
export function defaultCodeForStatus(status: number): ErrorCode {
    if (status === 503) return ErrorCodes.SERVICE_UNAVAILABLE;
    if (status === 504) return ErrorCodes.GATEWAY_TIMEOUT;
    return ErrorCodes.HTTP;
}

const WORK_LIMIT_DETAIL =
    /^workLimit: (input-length|transitions|lookups|live-states|sweep)$/;

/**
 * The limit a `WORK_LIMIT` refusal names in its `detail`, written `workLimit:
 * <limit>`.
 *
 * @param detail - The `detail` member of the error body
 * @returns The limit, or undefined when the detail names none this client knows
 */
export function readWorkLimit(
    detail: string | undefined,
): RecognitionLimit | undefined {
    const match = detail === undefined ? null : WORK_LIMIT_DETAIL.exec(detail);
    return match ? (match[1] as RecognitionLimit) : undefined;
}

/**
 * The response body a deployment running authentication returns for every
 * unauthenticated request. Authentication runs before routing, so the runtime
 * cannot say more than this without leaking which routes exist.
 */
const DENIAL_BODY_FIELD = 'error';
const DENIAL_BODY_VALUE = 'not_found';

/**
 * Whether a parsed response body is exactly the constant denial shape.
 *
 * A deployment with authentication enabled answers every unauthenticated
 * request with a 404 carrying this body, so a 404 is not proof that a route or
 * a resource is absent. The match is exact: a genuine not-found response that
 * names the missing thing carries extra fields and is not a denial.
 *
 * @param body - Parsed response body, or the raw text when it was not JSON
 * @returns True when the body is the constant denial shape
 */
export function isDenialShapedBody(body: unknown): boolean {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return false;
    }
    const record = body as Record<string, unknown>;
    const keys = Object.keys(record);
    return (
        keys.length === 1 &&
        keys[0] === DENIAL_BODY_FIELD &&
        record[DENIAL_BODY_FIELD] === DENIAL_BODY_VALUE
    );
}

/** Base error class for all client failures. */
export class EzClassifyError extends Error {
    /** Machine-readable error code. */
    public readonly code?: ErrorCode;
    /**
     * HTTP status when the error originated from a non-2xx server response.
     * Absent for errors raised before/after the wire call (input validation,
     * cache lookups, etc).
     */
    public readonly status?: number;
    /**
     * Parsed response body when the error originated from a non-2xx server
     * response. JSON-decoded when possible, otherwise the raw text.
     */
    public readonly body?: unknown;
    /**
     * The resolved request path (after Context-prefix rewriting) when the error
     * originated from a non-2xx server response. This is the exact `pathname`
     * the runtime saw, which is what its catch-all 404 body echoes back, the
     * fingerprint a caller needs to tell a genuinely missing route apart from
     * any other 404.
     */
    public readonly requestPath?: string;
    /**
     * Set when the failure was a 404 carrying the constant denial shape while
     * the client had a caller credential configured. The route may be fine and
     * the credential may be stale: check the credential before treating this as
     * a missing route or resource.
     */
    public readonly possiblyUnauthenticated?: true;
    /**
     * Seconds the server asked the caller to wait, set on a 429 or 503
     * response. It comes from the `Retry-After` header when that carries a
     * number of seconds, and from the body's `retryAfter` otherwise. Absent
     * when the server named no delay, and on every other failure.
     */
    public readonly retryAfter?: number;
    /**
     * The work limit a `WORK_LIMIT` refusal reached, read from its `detail`.
     * Absent on every other failure, and when the server did not name one.
     */
    public readonly workLimit?: RecognitionLimit;

    constructor(
        message: string,
        code?: ErrorCode,
        public detail?: string,
        opts?: {
            status?: number;
            body?: unknown;
            possiblyUnauthenticated?: true;
            requestPath?: string;
            retryAfter?: number;
            workLimit?: RecognitionLimit;
        },
    ) {
        super(message);
        this.name = 'EzClassifyError';
        this.code = code;
        if (opts) {
            this.status = opts.status;
            this.body = opts.body;
            this.possiblyUnauthenticated = opts.possiblyUnauthenticated;
            this.requestPath = opts.requestPath;
            this.retryAfter = opts.retryAfter;
            this.workLimit = opts.workLimit;
        }
    }
}
