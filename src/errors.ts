import type { RecognitionLimit } from '@ezclassify/types';

/** Stable client codes and the service codes known to this release. */
export const ErrorCodes = {
    /** The request is invalid. */
    INVALID_INPUT: 'INVALID_INPUT',
    /** A resource was not found or access was refused before routing. */
    NOT_FOUND: 'NOT_FOUND',
    /** The route does not accept the HTTP method. */
    METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
    /** The request conflicts with current state. */
    CONFLICT: 'CONFLICT',
    /** The request body exceeds the deployment limit. */
    BODY_LIMIT: 'BODY_LIMIT',
    /** The operation exceeded a work ceiling. */
    WORK_LIMIT: 'WORK_LIMIT',
    /** The Context lacks a component the operation needs. */
    MISSING_COMPONENT: 'MISSING_COMPONENT',
    /** Wait for the indicated retry interval. */
    RATE_LIMITED: 'RATE_LIMITED',
    /** The service cannot answer now. */
    UNAVAILABLE: 'UNAVAILABLE',
    /** The request exceeded its deadline. A 504 identifies a server timeout. */
    TIMEOUT: 'TIMEOUT',
    /** An internal server failure. */
    INTERNAL: 'INTERNAL',
    /** The deployment returned a malformed success response. */
    MALFORMED_RESPONSE: 'MALFORMED_RESPONSE',
    /** The transport failed before a response arrived. */
    NETWORK: 'NETWORK',
    /** A caller cancelled the request. */
    ABORTED: 'ABORTED',
    /** A redirect or an HTTP error without a service code. */
    HTTP: 'HTTP',
    /** A synchronous query needs a loaded Context. */
    NOT_LOADED: 'NOT_LOADED',
} as const;

/**
 * Machine-readable failure code. Services may return codes beyond
 * {@link ErrorCodes}.
 */
export type ErrorCode = string;

/** Structured information supplied with a refusal. */
export interface ErrorDetail {
    /**
     * Operation-specific reason, including client-side `invalid-unicode` for
     * document text.
     */
    reason?: string;
    /** JSON Pointer into the request body. */
    field?: string;
    /** Query or path parameter name. */
    parameter?: string;
    /** The affected resource, when the service can disclose it. */
    resource?: { kind: string; id: string };
    /** The work ceiling reached. */
    limit?: string;
}

/** Read known fields and preserve additional server detail for the caller. */
export function readErrorDetail(body: unknown): ErrorDetail | undefined {
    if (!body || typeof body !== 'object' || !('detail' in body)) return;
    const detail = body.detail;
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return;
    const record = detail as Record<string, unknown>;
    if (
        ['reason', 'field', 'parameter', 'limit'].some(
            (key) =>
                record[key] !== undefined && typeof record[key] !== 'string',
        )
    )
        return;
    const resource = record.resource;
    if (
        resource !== undefined &&
        (!resource ||
            typeof resource !== 'object' ||
            !('kind' in resource) ||
            typeof resource.kind !== 'string' ||
            !('id' in resource) ||
            typeof resource.id !== 'string')
    )
        return;
    return detail;
}

/** Fallback for an intermediary whose error carries no code. */
export function defaultCodeForStatus(status: number): ErrorCode {
    if (status === 503) return ErrorCodes.UNAVAILABLE;
    if (status === 504) return ErrorCodes.TIMEOUT;
    return ErrorCodes.HTTP;
}

/** Return a recognized work limit. The original spelling remains in the detail. */
export function readWorkLimit(
    detail: ErrorDetail | undefined,
): RecognitionLimit | undefined {
    switch (detail?.limit) {
        case 'input-length':
        case 'transitions':
        case 'lookups':
        case 'live-states':
        case 'sweep':
            return detail.limit;
        default:
            return undefined;
    }
}

/** The pre-routing denial always has exactly these two members. */
export function isDenialShapedBody(body: unknown): boolean {
    return (
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        Object.keys(body).length === 2 &&
        'code' in body &&
        body.code === ErrorCodes.NOT_FOUND &&
        'message' in body &&
        body.message === 'Not found.'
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
    /** X-Request-Id of the failing HTTP response, when available. */
    public readonly requestId?: string;
    /**
     * Parsed response body when the error originated from a non-2xx server
     * response. JSON-decoded when possible, otherwise the raw text.
     */
    public readonly body?: unknown;
    /** The path sent to the server after applying the Context prefix. */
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
        public readonly detail?: ErrorDetail,
        opts?: {
            requestId?: string;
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
            this.requestId = opts.requestId;
            this.body = opts.body;
            this.possiblyUnauthenticated = opts.possiblyUnauthenticated;
            this.requestPath = opts.requestPath;
            this.retryAfter = opts.retryAfter;
            this.workLimit = opts.workLimit;
        }
    }
}
