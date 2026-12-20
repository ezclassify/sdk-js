# REST client reference

`@ezclassify/rest-client` connects a JavaScript application to an EzClassify
REST deployment. The server evaluates markings, guides, and access policies.
The client handles transport, response decoding, connection state, and caching.

## Generate and browse

After installing the repository's dependencies, run `npm run docs` and open
`docs/api/index.html`. The public reference starts at [`src/index.ts`](../src/index.ts) and follows
the client facade, operation classes, and inherited adapter methods. The
`client-ops` and `scheme-state` modules explain types reachable through client
properties; they are not supported package import subpaths. Shared request and result
types come from the public `@ezclassify/types` package.

`npm run docs:source` separately writes `docs/source/index.html` for maintained
source modules and scripts. Those exports include internal implementation
details; they are not additional supported npm import subpaths. Tests,
generated spec-version output, vendored specifications, build output, and
dependency trees are excluded. TypeDoc describes exported source symbols;
it does not document shell workflows or prove implementation behavior.

Both commands fetch pinned TypeDoc and TypeScript tools through npm when they
are not cached. Generated references stay local and are excluded from Git and
the npm tarball.

## Connect and dispose

Use `connectContext` to bind a client to a Context. It reads the Context
description, one request, before resolving. The constructor creates the same
client without reading anything. The synchronous reads, such as
`scheme.getScheme()` and `guide.listGuideMeta()`, answer once `load()` has
settled; before that they throw with `NOT_LOADED`. The client runs no timers;
`destroy()` releases cached state when the host is finished with it.

Connection arguments select a Context and may supply separate credentials:
`auth` identifies the caller, while `contextToken` authorizes the application
and Context binding. `applicationId` names the registered application for usage
reporting and authorizes nothing; it is 1 to 128 visible ASCII characters and
the constructor refuses anything else. `connectContext` requires `contextId` and
refuses a connection without one before sending a request. Omit the version to
let the server choose: the Context token's default, or the newest published. A
concrete `contextVersion` pins the client to that version. One `timeout` covers
the whole request, including the token suppliers and the single replay, so
caller code that never settles ends in `TIMEOUT`. See generated option
descriptions for token suppliers, refresh behavior, headers, deadlines, and
cancellation.

## Operation surfaces

| Surface          | Responsibility                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `client.scheme`  | Marking processing, validation, aggregation, rendering, scanning, suggestions, and scheme descriptions                                     |
| `client.schemes` | The other schemes the Context holds: `get(key)` returns a view with the same operations as `client.scheme`                                 |
| `client.guide`   | Guide scanning, evaluation, and guide views                                                                                                |
| `client.access`  | Access checks and access-policy rule lists                                                                                                 |
| `client.context` | Operations on the resolved composition, including document audits, recorded guide decisions, access assessments, and crosswalk translation |

`EzClassifyClient` also satisfies `RemoteContextAdapter`, so consumers can use
its adapter methods directly. Public operations can reject with
`EzClassifyError`; inspect `code`, `status`, and the documented error fields.
A 429 or 503 may carry `retryAfter`, the seconds to wait before retrying.
`ErrorCodes` lists the known client and service codes. The set is open.
Use `detail.reason` for operation-specific failures and `detail.resource` to
identify a missing resource. Audit and decision reject malformed Unicode
locally with `INVALID_INPUT` and reason `invalid-unicode`.
Use `requestId` on the error or the `onResponse` callback to trace an HTTP
response through its `X-Request-Id` header.

Use `sliceText(text, span)` to read UTF-8 byte spans without splitting a
character. Pass the exact string the field describes, including any combining
marks.

## Caching

Response caching is enabled by default. Access decisions are never cached. A
`latest` or omitted version is mutable, so its entries expire after the fixed
lifetime the cache contract gives each operation: two minutes for `scan`, an
hour for `describeConcept`, `describeAllAccessRules` and `describeCrosswalks`,
five minutes for the rest. Entries under a concrete version pin do not expire
by time. An answer naming a different composition drops the entries and the
held description, scheme resources and loaded profile; the next `load()` reads
them again. The generated reference explains `load()`, `disableCache`, and
lifecycle methods at their owning symbols.

See [the README](../README.md) for application examples and
[DEVELOPMENT.md](../DEVELOPMENT.md) for native tests and conformance replay.
