# Response cache semantics

The cache contract every EzClassify REST client follows lives in the
[ezclassify/contracts](https://github.com/ezclassify/contracts) repository, beside the plans that measure it:
[`libs/conformance/cache/v1/CACHE-SEMANTICS.md`](https://github.com/ezclassify/contracts/blob/main/libs/conformance/cache/v1/CACHE-SEMANTICS.md).
Read that for what is cached, how entries are keyed, shared, canceled and
cleared, and why access decisions stay on the wire.

Users of this package want [the README](README.md) instead. What follows is how
`@ezclassify/rest-client` meets the contract, for anyone working on it.

## Where it lives

[`src/request-cache.ts`](src/request-cache.ts) is the cache: in-flight entries, refcounted
cancellation, TTL and LRU eviction. Every cached operation reaches it through
one chokepoint in [`src/ezclassify-client.ts`](src/ezclassify-client.ts):
`_cachedWire`. The operations the contract marks `never` or `uncached` do not
go through it; they go straight to the wire.

## This client's numbers

| Setting                                                           | Value               |
| ----------------------------------------------------------------- | ------------------- |
| Default unpinned TTL                                              | 5 minutes           |
| `scan`                                                            | 2 minutes           |
| `describeConcept`, `describeAllAccessRules`, `describeCrosswalks` | 1 hour              |
| LRU cap                                                           | 500 entries         |
| Pinned binding                                                    | no expiry; LRU only |

None of these is a constructor option.

## Connection state

`connectContext()` reads the Context description and nothing else. The client
holds it, together with the six scheme resource reads of each scheme it has
read and the guide metadata `load()` read, as connection state in
[`src/ezclassify-client.ts`](src/ezclassify-client.ts), outside the response
cache. `clearCache()` does not touch it. Each resource read goes out at a
concrete version: a pinned binding's own, with no description request, and
otherwise the held description's, read first when none is held. Concurrent
first reads of the description or of one resource share one request, held on
success and never read again until a composition move.

`fetchProfile()` is the public call that reads one scheme's six resources; the
plans for the resource operations drive it. `load()` reads them for every
scheme the description lists, plus one `guide/view?guideId=` per guide through
`buildGuideView`, which files that view in the response cache as well. The
synchronous reads answer from the held state once `load()` has settled under
the current composition, and throw `NOT_LOADED` otherwise. A profile is
installed from the held resources, and only in the generation its reads were
sent in.

## The composition rule

`_attempt` reads `X-EzClassify-Resolved-Composition` off every response,
success or error, before anything else. When it differs from the composition
the binding recorded, the client drops the response entries, the description,
the scheme resources, the profiles and the guide metadata at once, and bumps a
generation counter. The reporting answer belongs to the new generation: its
cache entry is spared by `RequestCache.clearExcept`, which keeps the entry
whose shared request carries the reporting signal, and a held read it answers
is installed. Any other read is held only when the generation it was sent in
is still current, so a read in flight across the move is delivered to its
caller and not held. `load()` starts
over when the generation moved while it read, at most three times. Nothing else
invalidates connection state, and the resolved version header is not read.

The profile and everything in it is frozen when it is installed, so the
synchronous views hand out shared immutable values rather than copies.

## Independent results

The cache stores one value per entry and hands every caller a
`structuredClone()` of it. The clone is taken per caller, after the shared
request settles, so callers joined on one in-flight request do not share an
object either. The cost is proportional to the size of the result.

## Malformed responses

[`src/response-check.ts`](src/response-check.ts) checks every Context operation response for the members
the contract requires, at any depth, from tables generated out of the vendored
OpenAPI document by [`scripts/generate-response-shapes.mjs`](scripts/generate-response-shapes.mjs) into
[`src/response-shapes.ts`](src/response-shapes.ts). The check runs where the response is decoded, inside
the call the cache wraps, so a response that fails it settles the entry as a
failure and the entry is evicted.

## Cancellation

Every cached operation takes an `AbortSignal` as `signal`. It is split off
before the key and body are built, so it never affects either.

## Tests

[`tests/request-cache.spec.ts`](tests/request-cache.spec.ts) covers the cache as a data structure.
[`tests/wire-cache-conformance.spec.ts`](tests/wire-cache-conformance.spec.ts) runs every plan in the vendored
`plans.json` (harness in [`tests/cache-plan-runner.ts`](tests/cache-plan-runner.ts) and
[`tests/cache-plan-transport.ts`](tests/cache-plan-transport.ts)), asserting the contract in wire trips through
the real client against the vendored wire corpus. [`tests/cache-invalidation.spec.ts`](tests/cache-invalidation.spec.ts)
and [`tests/malformed-response.spec.ts`](tests/malformed-response.spec.ts) cover the clearing and malformed-response
rules beyond what the plans measure.
