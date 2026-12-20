/**
 * Domain sub-operation classes for {@link EzClassifyClient}: `SchemeOps`,
 * `GuideOps`, and `AccessOps`. Each is accessed via `client.scheme.*`,
 * `client.guide.*`, and `client.access.*`. They hold no state of their own:
 * every method routes through the owning client's internal request surface.
 */

import { GENERIC_REFERENCE_SURFACE_NOUNS } from '@ezclassify/types';
import type {
    Assertion,
    DiffResult,
    SuggestResult,
    AccessDecision,
    AccessRuleDescription,
    ProcessingRole,
    MarkingDocument,
    CheckCoverageResult,
    ScanOptions,
    SchemePublicView,
    RenderResult,
    SchemeMetaView,
    CategoryView,
    ConceptView,
    GuideView,
    GuideMetaView,
    GuideScanResult,
    EvaluationResult,
    GuideSelection,
    GuideStructuralView,
    SchemeStructuralView,
    ConceptDescription,
    ContextCrosswalkDescriptor,
    ContextOperationResult,
    DocumentOperationResult,
    CrosswalkTranslationInput,
    CrosswalkTranslationResult,
    DocumentAssessmentInput,
    DocumentAuditReport,
    DocumentDecisionInput,
    DocumentDecisionResult,
    MarkingInput,
    AccessRequirementsDescription,
    RemoteAccessEngineAdapter,
    RemoteGuideEngineAdapter,
    RemoteContextSchemeEngineAdapter,
    ContextSchemes as ContextSchemesContract,
    ReferenceSurfaceKey,
    AggregateResult,
    ProcessResult,
    ValidateResult,
    ExplanationTrace,
    FormatCoverage,
    SuggestResultsByCategory,
    ScanOutcome,
    RenderOptions,
} from '@ezclassify/types';
import { EzClassifyError, ErrorCodes } from './errors';
import type {
    ContextComponentRef,
    EzClassifyClient,
} from './ezclassify-client';
import { SchemeState, deepFreeze } from './scheme-state';
import { parseContextOperationResult } from './context-envelope';
import { assertUnicode } from './text';
import { MAX_UNPINNED_TTL_MS } from './request-cache';

/**
 * Longer TTL for metadata-ish ops: concept descriptions don't change within a
 * session. The longest an unpinned entry is allowed to live.
 */
const LONG_TTL_MS = MAX_UNPINNED_TTL_MS;

/**
 * Shorter TTL for scan results: text may repeat but result currency matters
 * more.
 */
const SCAN_TTL_MS = 2 * 60 * 1000;

/**
 * Vocabulary key a guide uses to rename its own reference surface, per the
 * `GuideMetaView.referenceSurfaceLabel` contract in `@ezclassify/types`.
 *
 * The generic noun a guide that declares no override wears comes from the same
 * contract. A local engine resolves it at its own chokepoint and hands the
 * caller a finished `referenceSurfaceLabel`; no wire route reports a guide's,
 * so the client resolves the documented override key itself and falls back to
 * the published generic.
 */
const GUIDEBOOK_TERM_KEY: ReferenceSurfaceKey = 'guidebook';

/**
 * Combine chosen facts with the marking in the order the local adapter settles
 * them.
 */
function markingBody(
    input: string | Assertion[],
    options?: Record<string, unknown>,
): Record<string, unknown> {
    if (!Array.isArray(input)) return { marking: input, ...options };
    const chosen = options?.assertions;
    // A chosen value that is not a list goes out as given, for the server to
    // refuse as it does beside text, rather than being dropped here.
    let assertions: unknown = input;
    if (Array.isArray(chosen)) assertions = withChosenFacts(input, chosen);
    else if (chosen !== undefined) assertions = chosen;
    return { ...options, assertions };
}

/**
 * The facts of a marking with the facts already chosen added, as one list: the
 * marking's facts in order, then each chosen fact the marking does not already
 * state. A fact both state goes out once, as the marking has it.
 *
 * This is the list the engine settles when it is handed facts and chosen facts
 * together. Two facts are the same fact when they share a category, a concept
 * and a value, an absent value being distinct from an empty one, which is how
 * the engine tells them apart.
 */
function withChosenFacts(
    stated: readonly Assertion[],
    chosen: readonly Assertion[],
): Assertion[] {
    const factKey = (fact: Assertion) =>
        JSON.stringify([
            fact.categoryId,
            fact.conceptId,
            fact.value === undefined ? null : fact.value,
        ]);
    const held = new Set(stated.map(factKey));
    return [...stated, ...chosen.filter((fact) => !held.has(factKey(fact)))];
}

/** Validate and suggest take one source, including empty text or an empty list. */
function textOrFactsBody(
    input: string | Assertion[],
    options?: Record<string, unknown>,
): Record<string, unknown> {
    return Array.isArray(input)
        ? { ...(options ?? {}), assertions: input }
        : { ...options, marking: input };
}

/**
 * Reject a result with no rendered marking before a cached call can settle.
 *
 * A validate, process or preset result and an explanation trace each write the
 * marking back as `rendered`, so that is the one member worth checking before
 * the answer is filed for every later caller.
 *
 * @param pending - The unwrapped wire result
 * @param operation - The operation named in the failure message
 * @returns The result, typed as the operation promised
 * @throws {EzClassifyError} When the body is not an object with a `rendered`
 *   string
 */
async function checkedMarkingResult<T>(
    pending: Promise<unknown>,
    operation: string,
): Promise<T> {
    const result = await pending;
    if (
        result === null ||
        typeof result !== 'object' ||
        Array.isArray(result) ||
        typeof (result as Record<string, unknown>).rendered !== 'string'
    ) {
        throw new EzClassifyError(
            `Context ${operation} result is missing its rendered marking`,
            ErrorCodes.MALFORMED_RESPONSE,
        );
    }
    return result as T;
}

/**
 * Query string for the Context route's `describe-concept`, which carries its
 * arguments in the URL rather than in a body.
 *
 * `URLSearchParams` percent-encodes each value, which matters: a concept id is
 * scheme-authored text and nothing stops one carrying an `&`.
 */
function describeConceptQuery(
    conceptId: string,
    categoryId: string,
    view?: string,
): URLSearchParams {
    const query = new URLSearchParams({ conceptId, categoryId });
    if (view !== undefined) query.set('view', view);
    return query;
}

/**
 * Peel the transport-only `signal` off an options bag.
 *
 * It cancels the request; it is not part of the operation the server runs, so
 * it must reach neither the wire body nor the cache key.
 */
function splitSignal(options?: object): {
    signal: AbortSignal | undefined;
    rest: Record<string, unknown> | undefined;
} {
    const record = options as Record<string, unknown> | undefined;
    if (!record || !('signal' in record)) {
        return { signal: undefined, rest: record };
    }
    const { signal, ...rest } = record;
    return { signal: signal as AbortSignal | undefined, rest };
}

/**
 * Check the suggest-for-categories wire response, which is already the map the
 * adapter contract promises: one {@link SuggestResult} per category id.
 *
 * Every requested category has to come back with a result. A caller indexes the
 * map by an id it already holds and dereferences what it finds, so a partial or
 * malformed answer would hand it `undefined` typed as a `SuggestResult` and the
 * failure would land somewhere unrelated.
 *
 * Category ids are scheme-authored text, so presence is read from the entries
 * the server actually sent, never through the prototype chain: a category named
 * `toString` is not answered by `Object.prototype`, and one named `__proto__`
 * comes back as an ordinary entry of the returned map.
 *
 * @param wire - The unwrapped wire result
 * @param categoryIds - The categories the request named
 * @returns The results keyed by category id
 * @throws {EzClassifyError} When the body is not a map of results covering
 *   every requested category
 */
function checkedSuggestionsByCategory(
    wire: unknown,
    categoryIds: string[],
): SuggestResultsByCategory {
    if (wire === null || typeof wire !== 'object' || Array.isArray(wire)) {
        throw new EzClassifyError(
            'suggest-for-categories response is not a map of results keyed by category id',
            ErrorCodes.MALFORMED_RESPONSE,
        );
    }
    const byCategory = new Map<string, SuggestResult>();
    for (const [categoryId, result] of Object.entries(wire)) {
        if (
            result === null ||
            typeof result !== 'object' ||
            Array.isArray(result)
        ) {
            throw new EzClassifyError(
                `suggest-for-categories response carries no result for category "${categoryId}"`,
                ErrorCodes.MALFORMED_RESPONSE,
            );
        }
        byCategory.set(categoryId, result as SuggestResult);
    }
    const missing = categoryIds.filter((id) => !byCategory.has(id));
    if (missing.length > 0) {
        throw new EzClassifyError(
            `suggest-for-categories response answered no result for: ${missing.join(', ')}`,
            ErrorCodes.MALFORMED_RESPONSE,
        );
    }
    return Object.fromEntries(byCategory);
}

const NO_PROFILE_MESSAGE = 'No scheme profile loaded. Call load() first.';

const UNLISTED_SCHEME_MESSAGE =
    'No scheme profile for this key: the Context does not list a scheme under it.';

const NO_GUIDE_META_MESSAGE = 'No guide metadata loaded. Call load() first.';

/**
 * The held profile of one scheme, and the synchronous reads over it.
 *
 * The client keeps one per scheme key and empties them all when an answer names
 * a different composition.
 *
 * @internal
 */
export class SchemeProfileState extends SchemeState {
    get _activeProfile(): SchemePublicView | null {
        return this._profile;
    }

    _setActiveProfile(view: SchemePublicView | null): void {
        this._profile = view === null ? null : deepFreeze(view);
        this.invalidateConceptMap();
    }

    protected _loadProfile(): SchemePublicView {
        // Reached only once load() has settled (see SchemeOps._state), so a
        // missing profile is a key the Context does not list, which loading
        // again would not change.
        if (!this._profile) {
            throw new EzClassifyError(
                UNLISTED_SCHEME_MESSAGE,
                ErrorCodes.INVALID_INPUT,
            );
        }
        return this._profile;
    }
}

/**
 * The schemes a Context holds, reached by key. `client.scheme` is the primary;
 * this collection is how a caller gets any other.
 */
export class ContextSchemes implements ContextSchemesContract<SchemeOps> {
    /**
     * @param _view - Finds or creates the owning client's view for a key.
     * @internal
     */
    constructor(private readonly _view: (key: string) => SchemeOps) {}

    /**
     * The view of the scheme a key names.
     *
     * `key` is a scheme's Context-local key, as `describeSchemes()` lists it.
     * The server decides whether the Context holds it: an operation on a key it
     * does not hold rejects with the server's 404 `NOT_FOUND`, and nothing
     * falls back to the primary, because a marking checked in a scheme its
     * author did not choose can look valid and be wrong.
     *
     * The client's `load()` reads the profile of every scheme the Context
     * lists, so their views answer synchronous reads once it settles. The same
     * key returns the same view, always bound to that key: the primary's key
     * does not return `client.scheme`, which follows whichever scheme is
     * primary now.
     *
     * @param key - The scheme's key
     * @returns The view bound to that key
     * @throws {EzClassifyError} When `key` is blank or not a string. It could
     *   never name a scheme, and an absent key would address the primary.
     */
    get(key: string): SchemeOps {
        if (typeof key !== 'string' || key.trim() === '') {
            throw new EzClassifyError(
                'schemes.get() needs the key of a scheme the Context holds.',
                ErrorCodes.INVALID_INPUT,
            );
        }
        return this._view(key);
    }
}

/**
 * Scheme-domain operations on a remote EzClassify REST API, bound to one of the
 * schemes the Context holds. `client.scheme` is the primary scheme's view,
 * handed out as `ContextAdapter.scheme` so a component that only marks text
 * never learns it came from a Context; `client.schemes.get(key)` is the view of
 * any other.
 *
 * It is the marking-family view of one client, not a second engine: every
 * method routes through the owning client. The selector picks the view, never
 * an argument: a view bound to a held scheme other than the primary sends
 * `?scheme=<selector>` on every operation and every profile read, and keys its
 * cache entries by that selector, so no answer one scheme gave is served for
 * another. The primary's synchronous reads are the client's own; any other view
 * answers them from its own profile.
 */
export class SchemeOps implements RemoteContextSchemeEngineAdapter {
    /**
     * @param _c - The owning client.
     * @param _selector - Context-local key of the held scheme this view is
     *   bound to; absent for the primary, which is addressed by no `?scheme=`.
     * @internal
     */
    constructor(
        private readonly _c: EzClassifyClient,
        readonly _selector?: string,
    ) {}

    /**
     * The held profile the synchronous reads answer from. Asked of the client
     * each time, because a composition move replaces it, and refused until the
     * client's `load()` has settled under the current composition: the same
     * rule the guide reads follow.
     *
     * @throws {EzClassifyError} With `NOT_LOADED` before `load()` has settled
     */
    private get _state(): SchemeProfileState {
        if (!this._c._isLoaded()) {
            throw new EzClassifyError(
                NO_PROFILE_MESSAGE,
                ErrorCodes.NOT_LOADED,
            );
        }
        return this._c._schemeState(this._selector);
    }

    /**
     * A path under this view's scheme resource, with the view's selector on it.
     * One builder for every operation and read, so none can leave the selector
     * off and quietly answer from the primary.
     */
    private _path(op: string, query?: URLSearchParams): string {
        const params = new URLSearchParams(query);
        if (this._selector !== undefined) params.set('scheme', this._selector);
        const path = this._c._ctxScopedPath(`scheme/${op}`);
        const search = params.toString();
        return search ? `${path}?${search}` : path;
    }

    /** Whether the owning client has an active connection to the REST API. */
    get connected(): boolean {
        return this._c.connected;
    }

    /**
     * Release the owning client's resources.
     *
     * This adapter holds none of its own: its cache and connection are the
     * client's, so destroying it destroys the client it came from.
     *
     * That makes it wider than it looks. A component handed this object as
     * `ContextAdapter.scheme` and disposing it on unmount takes down the
     * client, its cache, and every sibling family surface with it, including
     * {@link ContextOps} on `client.context`. Ownership of the client belongs to
     * whoever constructed it; a component that was merely handed the scheme
     * view should not be calling this.
     */
    destroy(): void {
        this._c.destroy();
    }

    /**
     * Return the held public profile synchronously, with no request. Available
     * once the client's `load()` has settled, and until an answer names a
     * different composition.
     *
     * @throws {EzClassifyError} With `NOT_LOADED` before `load()` has settled,
     *   and `INVALID_INPUT` for a key the Context does not list
     */
    getScheme(): SchemePublicView {
        const profile = this._state._activeProfile;
        if (!profile) {
            throw new EzClassifyError(
                UNLISTED_SCHEME_MESSAGE,
                ErrorCodes.INVALID_INPUT,
            );
        }
        return profile;
    }

    /**
     * Read this scheme's public profile from its six resources and hold them.
     *
     * Each resource costs a request only when it is not already held, so a
     * repeat costs nothing, and `load()` later reads none of them again. The
     * synchronous reads answer once `load()` has settled; this answers the
     * profile asynchronously without waiting for the rest of what `load()`
     * reads.
     */
    async fetchProfile(): Promise<SchemePublicView> {
        return this._c._readSchemeResources(this._selector);
    }

    /**
     * Process a marking, including any assertions chosen on other scopes. Name
     * outputs and suggestion categories to include them in the result.
     */
    async process(
        input: string | Assertion[],
        options?: {
            inputFormat?: string;
            outputFormat?: string;
            assertions?: Assertion[];
            role?: ProcessingRole;
            document?: MarkingDocument;
            scope?: string;
            outputs?: string[];
            suggestFor?: string[];
            evaluateConditions?: string[];
            signal?: AbortSignal;
        },
    ): Promise<ProcessResult> {
        const { signal, rest } = splitSignal(options);
        const body = markingBody(input, rest);
        return this._c._cachedWire(
            'process',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                checkedMarkingResult<ProcessResult>(
                    this._c._requestEngine<unknown>(
                        'POST',
                        this._path('process'),
                        wireBody,
                        wireSignal,
                    ),
                    'process',
                ),
            { signal },
        );
    }

    /**
     * Combine text markings. Contributors are whole markings unless the role is
     * part.
     */
    async aggregate(
        markings: string[],
        options?: {
            inputFormat?: string;
            outputFormat?: string;
            role?: ProcessingRole;
            document?: { whole?: MarkingInput };
            scope?: string;
            signal?: AbortSignal;
        },
    ): Promise<AggregateResult> {
        const { signal, rest } = splitSignal(options);
        const body = { markings, ...rest };
        return this._c._cachedWire(
            'aggregate',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                this._c._requestEngine<AggregateResult>(
                    'POST',
                    this._path('aggregate'),
                    wireBody,
                    wireSignal,
                ),
            { signal },
        );
    }

    /**
     * Combine sets of assertions. Contributors are whole markings unless the
     * role is part.
     */
    async aggregateAssertions(
        assertionSets: Assertion[][],
        options?: {
            outputFormat?: string;
            role?: ProcessingRole;
            document?: { whole?: MarkingInput };
            scope?: string;
            signal?: AbortSignal;
        },
    ): Promise<AggregateResult> {
        const { signal, rest } = splitSignal(options);
        const body = { assertionSets, ...(rest ?? {}) };
        return this._c._cachedWire(
            'aggregateAssertions',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                this._c._requestEngine<AggregateResult>(
                    'POST',
                    this._path('aggregate'),
                    wireBody,
                    wireSignal,
                ),
            { signal },
        );
    }

    /**
     * Expand a named label preset by id on the server and return what validate
     * answers for the marking it stands for. The preset's `marking` string and
     * expansion rules never leave the server.
     *
     * A preset is a stored marking, so there is nothing to correct and no fix
     * path to offer: the answer is the facts, the verdicts, the rendering and
     * its assessment, the notices and the color.
     *
     * The Context names the scheme, so the request carries no scheme id.
     * `outputFormat` names the output the preset's marking is written in.
     */
    async applyPreset(
        presetId: string,
        options?: { outputFormat?: string },
    ): Promise<ValidateResult> {
        const body = { presetId, ...(options ?? {}) };
        const path = this._path('apply-preset');
        return this._c._cachedWire(
            'applyPreset',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                checkedMarkingResult<ValidateResult>(
                    this._c._requestEngine<unknown>(
                        'POST',
                        path,
                        wireBody,
                        wireSignal,
                    ),
                    'apply-preset',
                ),
        );
    }

    /**
     * Generate suggestions for completing or modifying a marking: the options a
     * picker may offer, and only those. How the marking reads and whether it
     * stands are what {@link validate} and {@link process} answer.
     *
     * `input` is the marking as text or as facts, one or the other. Text typed
     * beside facts already chosen is what {@link process} answers, with the
     * categories to offer options for named in `suggestFor`. `inputFormat` says
     * how text is read, so the server refuses it beside facts.
     *
     * Until the marking is established, suggestions offer the establishing
     * choices when available. Ordinary requirements give hints in `requires`.
     * With a filter, `includeGated` adds matching choices that conflict with
     * the current marking. These rows carry `gated`.
     */
    async suggest(
        input: string | Assertion[],
        options?: {
            inputFormat?: string;
            outputFormat?: string;
            filter?: string;
            scope?: string;
            includeGated?: boolean;
            signal?: AbortSignal;
        },
    ): Promise<SuggestResult> {
        const { signal, rest } = splitSignal(options);
        const body = textOrFactsBody(input, rest);
        return this._c._cachedWire(
            'suggest',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                this._c._requestEngine<SuggestResult>(
                    'POST',
                    this._path('suggest'),
                    wireBody,
                    wireSignal,
                ),
            { signal },
        );
    }

    /**
     * Suggest for several categories at once against one committed assertion
     * set, keyed by category id.
     *
     * Each category is answered as if its own assertions were not yet chosen,
     * so a picker offers the alternatives to the current selection rather than
     * only what is still addable beside it. The caller sends its full committed
     * set once; the exclusion is done for it. Each entry holds that category's
     * options and no other's, and none offers a label preset, which belongs to
     * no category.
     *
     * One round trip where a form would otherwise fan out one `suggest` per
     * field. An author who is processing the marking anyway gets the same map
     * from that call by naming the categories in `suggestFor`. The operation is
     * part of the 1.0 Context contract; a server that does not implement it is
     * version-incompatible.
     *
     * @param assertions - The caller's full committed assertion set
     * @param categoryIds - Categories to produce suggestions for
     * @param options - Output format, suggestion scope, and the caller's
     *   cancellation signal
     * @returns One {@link SuggestResult} per requested category id
     */
    async suggestForCategories(
        assertions: Assertion[],
        categoryIds: string[],
        options?: {
            outputFormat?: string;
            scope?: string;
            signal?: AbortSignal;
        },
    ): Promise<SuggestResultsByCategory> {
        const { signal, rest } = splitSignal(options);
        const body = {
            assertions,
            categoryIds,
            ...(rest ?? {}),
        };
        // The response is checked inside the thunk, not after it: a cache
        // entry settles when its thunk resolves, so validating outside would
        // file a malformed body as a good answer. The answer is the map
        // itself, so naming no category gets back `{}`; the envelope lets
        // that through and the key check below decides.
        return this._c._cachedWire(
            'suggestForCategories',
            this._c._schemeCacheKey(this._selector),
            body,
            async (wireSignal, wireBody) =>
                checkedSuggestionsByCategory(
                    await this._c._requestEngine<unknown>(
                        'POST',
                        this._path('suggest-for-categories'),
                        wireBody,
                        wireSignal,
                        { emptyResult: 'allowed' },
                    ),
                    categoryIds,
                ),
            { signal },
        );
    }

    /**
     * Scan a document and extract all marking strings found within it.
     *
     * Each result carries a validation for the role in which it was found.
     * Fixes name the error ids in that validation. For an unread mark, they
     * name its own errors. A mark with no errors member was never evaluated.
     * Check `limits` to see how far the scan ran.
     *
     * `unmarked` lists the spans of `text` that no part marking governs where
     * the scheme requires one. When `text` is one piece of a larger document,
     * such as one field of a form, pass the markings the rest of the document
     * carries as `options.document`: the whole and any sibling part markings.
     * They decide whether a part marking is required and are not scanned
     * themselves. Without `document`, `text` is treated as the whole document.
     * The same text with the same `document` is answered from the cache.
     */
    async scan(
        text: string,
        options?: ScanOptions & { signal?: AbortSignal },
    ): Promise<ScanOutcome> {
        const { signal, rest } = splitSignal(options);
        const body = { text, ...(rest ?? {}) };
        return this._c._cachedWire(
            'scan',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                this._c._requestEngine<ScanOutcome>(
                    'POST',
                    this._path('scan'),
                    wireBody,
                    wireSignal,
                ),
            { ttlMs: SCAN_TTL_MS, signal },
        );
    }

    /** Render assertions directly into a marking string without re-parsing. */
    async render(
        assertions: Assertion[],
        format?: string,
        options?: RenderOptions,
    ): Promise<RenderResult> {
        const { signal, preservation } = options ?? {};
        const body = { assertions, outputFormat: format, preservation };
        return this._c._cachedWire(
            'render',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                checkedMarkingResult<RenderResult>(
                    this._c._requestEngine(
                        'POST',
                        this._path('render'),
                        wireBody,
                        wireSignal,
                    ),
                    'render',
                ),
            { signal },
        );
    }

    /**
     * Collect concept-attached notices for the given assertions.
     *
     * Reach for this when all you have is a set of assertions. Any result that
     * describes a marking already carries the same list on its `notices` field,
     * so a caller that has just processed, validated, aggregated or scanned has
     * the notices in hand and does not need this call.
     */
    async collectNotices(assertions: Assertion[]): Promise<
        Array<{
            conceptId: string;
            conceptName: string;
            type: string;
            text: string;
            required: boolean;
        }>
    > {
        return this._c._requestEngine<
            Array<{
                conceptId: string;
                conceptName: string;
                type: string;
                text: string;
                required: boolean;
            }>
        >('POST', this._path('notices'), { assertions });
    }

    /**
     * Compare the parts with the whole. The scheme decides how to treat empty
     * markings.
     */
    async checkCoverage(
        whole: string,
        parts: string[],
        options?: {
            inputFormat?: string;
            outputFormat?: string;
            signal?: AbortSignal;
        },
    ): Promise<CheckCoverageResult> {
        const { signal, rest } = splitSignal(options);
        return this._c._requestEngine<CheckCoverageResult>(
            'POST',
            this._path('check-coverage'),
            { whole, parts, ...rest },
            signal,
        );
    }

    /**
     * Describe a concept's usage: definition, guidance, and applicable rules.
     *
     * The Context route carries the concept, category, and optional view in the
     * query and has no request body. A concept or category the scheme does not
     * declare is refused: the {@link EzClassifyError} has status 404, code
     * `NOT_FOUND` and a `detail` naming the query parameter and the id, which
     * is what tells it apart from the codeless 404 of a refused credential.
     *
     * `view` is a key of the concept's `views`; omitted, the concept is named
     * in its default view.
     */
    async describeConcept(
        conceptId: string,
        categoryId: string,
        options?: { view?: string },
    ): Promise<ConceptDescription> {
        // The route takes its arguments in the query, so the cache key is
        // built from them rather than from a request body.
        const body = { conceptId, categoryId, view: options?.view };
        return this._c._cachedWire(
            'describeConcept',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal) =>
                this._c._requestEngine<ConceptDescription>(
                    'GET',
                    this._path(
                        'describe-concept',
                        describeConceptQuery(
                            conceptId,
                            categoryId,
                            options?.view,
                        ),
                    ),
                    undefined,
                    wireSignal,
                ),
            { ttlMs: LONG_TTL_MS },
        );
    }

    /**
     * Judge the marking for its role. Omit scope to check every applicable
     * category.
     */
    async validate(
        input: string | Assertion[],
        options?: {
            inputFormat?: string;
            outputFormat?: string;
            role?: ProcessingRole;
            document?: MarkingDocument;
            scope?: string;
            signal?: AbortSignal;
        },
    ): Promise<ValidateResult> {
        const { signal, rest } = splitSignal(options);
        const body = textOrFactsBody(input, rest);
        return this._c._cachedWire(
            'validate',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                checkedMarkingResult<ValidateResult>(
                    this._c._requestEngine<unknown>(
                        'POST',
                        this._path('validate'),
                        wireBody,
                        wireSignal,
                    ),
                    'validate',
                ),
            { signal },
        );
    }

    /** Explain how the marking was read, settled and judged. */
    async explain(
        input: string | Assertion[],
        options?: {
            inputFormat?: string;
            outputFormat?: string;
            assertions?: Assertion[];
            role?: ProcessingRole;
            document?: MarkingDocument;
            scope?: string;
            signal?: AbortSignal;
        },
    ): Promise<ExplanationTrace> {
        const { signal, rest } = splitSignal(options);
        const body = markingBody(input, rest);
        return this._c._cachedWire(
            'explain',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                checkedMarkingResult<ExplanationTrace>(
                    this._c._requestEngine<unknown>(
                        'POST',
                        this._path('explain'),
                        wireBody,
                        wireSignal,
                    ),
                    'explain',
                ),
            { signal },
        );
    }

    /**
     * Diff two marking strings, returning added, removed, and common
     * assertions.
     */
    async diff(
        a: string,
        b: string,
        options?: { inputFormat?: string; signal?: AbortSignal },
    ): Promise<DiffResult> {
        const { signal, rest } = splitSignal(options);
        const body = { a, b, ...(rest ?? {}) };
        return this._c._cachedWire(
            'diff',
            this._c._schemeCacheKey(this._selector),
            body,
            (wireSignal, wireBody) =>
                this._c._requestEngine<DiffResult>(
                    'POST',
                    this._path('diff'),
                    wireBody,
                    wireSignal,
                ),
            { signal },
        );
    }

    /**
     * Build a render-ready structural view of this scheme. Cached like any
     * other cached operation.
     */
    async buildSchemeView(): Promise<SchemeStructuralView> {
        return this._c._cachedWire(
            'buildSchemeView',
            this._c._schemeCacheKey(this._selector),
            null,
            (wireSignal) =>
                this._c._requestEngine<SchemeStructuralView>(
                    'GET',
                    this._path('view'),
                    undefined,
                    wireSignal,
                ),
        );
    }

    // -- synchronous views of the cached profile ---------------------------
    //
    // Each view reads its own cached profile state. The primary's is the one
    // the owning client installs into, so a composition change reaches it.

    /** Scheme identity and configuration metadata from the cached profile. */
    getSchemeMeta(): SchemeMetaView {
        return this._state.getSchemeMeta();
    }

    /** Resolved category views for every category in the cached profile. */
    listCategories(): CategoryView[] {
        return this._state.listCategories();
    }

    /** Concepts in a category as resolved views, optionally with nesting depth. */
    getConceptsInCategory(categoryId: string): ConceptView[];
    getConceptsInCategory(
        categoryId: string,
        options: { nested: true },
    ): Array<{ concept: ConceptView; depth: number }>;
    getConceptsInCategory(
        categoryId: string,
        options?: { nested: true },
    ): ConceptView[] | Array<{ concept: ConceptView; depth: number }> {
        return options
            ? this._state.getConceptsInCategory(categoryId, options)
            : this._state.getConceptsInCategory(categoryId);
    }

    /**
     * Which of the scheme's categories a format writes, answered from the
     * cached profile with no request. See
     * {@link SchemeState.getFormatCoverage}.
     *
     * @param formatId - Format to report on; defaults to the scheme's
     *   `defaultOutputFormat`.
     */
    getFormatCoverage(formatId?: string): FormatCoverage {
        return this._state.getFormatCoverage(formatId);
    }
}

/**
 * Guide-domain operations on a remote EzClassify REST API. Access via
 * `client.guide.*`, and handed out as `ContextAdapter.guide`.
 */
export class GuideOps implements RemoteGuideEngineAdapter {
    /** @internal */
    constructor(private readonly _c: EzClassifyClient) {}

    /**
     * Metadata held for each loaded guide, keyed by guide id, in the order
     * `load()` recorded them.
     */
    private readonly _meta = new Map<string, GuideMetaView>();

    /**
     * Every guide the Context declares, its metadata in precedence order, once
     * the client's `load()` has settled.
     *
     * @throws {EzClassifyError} Before `load()` has settled
     */
    private _loadedMeta(): GuideMetaView[] {
        const description = this._c._contextDescription;
        if (!description || !this._c._isLoaded()) {
            throw new EzClassifyError(
                NO_GUIDE_META_MESSAGE,
                ErrorCodes.NOT_LOADED,
            );
        }
        return description.guides.flatMap((guide) => {
            const meta = this._meta.get(guide.id);
            return meta ? [meta] : [];
        });
    }

    /**
     * Metadata-only views of every guide the Context declares, in precedence
     * order. A projection of {@link listGuideMeta}, answered from what `load()`
     * holds.
     *
     * @throws {EzClassifyError} Before `load()` has settled
     */
    listGuides(): GuideView[] {
        const schemeId = this._c._contextDescription?.scheme.id ?? '';
        return this._loadedMeta().map((meta) => ({
            id: meta.id,
            name: meta.name,
            version: meta.version,
            ...(meta.description ? { description: meta.description } : {}),
            schemeId,
        }));
    }

    /**
     * Metadata for every guide the Context declares, in precedence order,
     * answered with no request from what `load()` holds: the ids and versions
     * from the Context description, the name, description and rule count from
     * each guide's view. Empty for a Context that declares no guide.
     *
     * @throws {EzClassifyError} Before `load()` has settled
     */
    listGuideMeta(): GuideMetaView[] {
        return this._loadedMeta();
    }

    /**
     * Metadata for one guide, or the first the Context declares when `guideId`
     * is omitted. `undefined` when the Context declares no such guide.
     *
     * @throws {EzClassifyError} Before `load()` has settled
     */
    getGuideMeta(guideId?: string): GuideMetaView | undefined {
        const loaded = this._loadedMeta();
        if (guideId === undefined) return loaded[0];
        return loaded.find((meta) => meta.id === guideId);
    }

    /**
     * Hold one declared guide's metadata, read off its view.
     *
     * The view goes through {@link buildGuideView}, so it is also filed as that
     * call's cached entry. `version` comes from the Context description,
     * because a structural view does not report one. Held only when the view
     * belongs to the composition the client records now.
     *
     * Called by the client's load()
     *
     * @internal
     */
    async _loadGuideMeta(guide: ContextComponentRef): Promise<void> {
        if (this._meta.get(guide.id)?.version === guide.resolvedVersion) return;
        const sentIn = this._c._generation;
        let answeredIn: number | undefined;
        const view = await this._guideView(guide.id, (generation) => {
            answeredIn = generation;
        });
        // Held under the generation the view belongs to: the one it was sent
        // in, or the new one when its own answer reported a move. A view a
        // move overtook is delivered and held nowhere.
        if ((answeredIn ?? sentIn) !== this._c._generation) return;
        const ruleCount =
            view.categories.reduce((n, cat) => n + cat.items.length, 0) +
            view.uncategorized.length;
        const override = view.vocabulary?.[GUIDEBOOK_TERM_KEY];
        this._meta.set(guide.id, {
            id: view.id,
            version: guide.resolvedVersion,
            name: view.name,
            ...(view.description ? { description: view.description } : {}),
            ...(view.marking !== undefined ? { marking: view.marking } : {}),
            ruleCount,
            referenceSurfaceLabel: {
                singular:
                    override?.singular ??
                    GENERIC_REFERENCE_SURFACE_NOUNS[GUIDEBOOK_TERM_KEY]
                        .singular,
                plural:
                    override?.plural ??
                    GENERIC_REFERENCE_SURFACE_NOUNS[GUIDEBOOK_TERM_KEY].plural,
            },
        });
    }

    /**
     * Whether a guide's metadata is held.
     *
     * @internal
     */
    _holdsGuideMeta(guideId: string): boolean {
        return this._meta.has(guideId);
    }

    /**
     * Drop every guide's metadata, on a composition move.
     *
     * @internal
     */
    _dropGuideMeta(): void {
        this._meta.clear();
    }

    /** Scan text against every guide attached to this Context. */
    async scan(text: string, guideId?: string): Promise<GuideScanResult[]> {
        return this._c._requestEngine<GuideScanResult[]>(
            'POST',
            this._c._ctxScopedPath('guide/scan'),
            { text, ...(guideId === undefined ? {} : { guideId }) },
        );
    }

    /**
     * Evaluate rule selections grouped by guide, including explicitly empty
     * selections.
     */
    async evaluate(selections: GuideSelection[]): Promise<EvaluationResult> {
        return this._c._requestEngine<EvaluationResult>(
            'POST',
            this._c._ctxScopedPath('guide/evaluate'),
            { selections },
        );
    }

    /**
     * Build a render-ready structural view of one Context guide, or of the
     * first the Context declares when `guideId` is omitted. Cached like any
     * other cached operation, keyed by the guide id. An id the Context does not
     * hold, a blank one included, rejects with a 404 whose `code` is
     * `NOT_FOUND`, and is not cached.
     */
    async buildGuideView(guideId?: string): Promise<GuideStructuralView> {
        return this._guideView(guideId);
    }

    /**
     * The cached guide view, telling `answered` which composition generation
     * the answer belongs to when this call sent the request itself.
     */
    private _guideView(
        guideId: string | undefined,
        answered?: (generation: number) => void,
    ): Promise<GuideStructuralView> {
        // Sent exactly as given, a blank id included: the server answers an id
        // the Context does not hold with 404 `NOT_FOUND`.
        const query =
            guideId === undefined ? '' : `?${new URLSearchParams({ guideId })}`;
        return this._c._cachedWire(
            'buildGuideView',
            this._c._stackCacheKey(),
            guideId === undefined ? null : { guideId },
            async (wireSignal) => {
                const { body, generation } = await this._c._requestTagged(
                    'GET',
                    `${this._c._ctxScopedPath('guide/view')}${query}`,
                    undefined,
                    wireSignal,
                );
                answered?.(generation);
                return parseContextOperationResult<GuideStructuralView>(
                    body,
                    'forbidden',
                ).result;
            },
        );
    }

    /**
     * Structural views for every guide the Context declares, in precedence
     * order.
     *
     * The view route answers for one guide at a time, so this names each guide
     * from the Context description and asks for its view through
     * {@link buildGuideView}. A Context that declares no guide is answered with
     * no view request at all.
     */
    async buildGuideViews(): Promise<GuideStructuralView[]> {
        const { guides } = await this._c.describeContext();
        return Promise.all(
            guides.map((guide) => this.buildGuideView(guide.id)),
        );
    }
}

/**
 * Composed operations on a remotely resolved EzClassify Context. Access via
 * `client.context.*`.
 *
 * Holds no resources of its own and declares no `destroy()`: every method
 * routes through the owning client. Releasing a Context's resources means
 * releasing the client's, which is `EzClassifyClient.destroy()` (equally,
 * `client.scheme.destroy()`; see {@link SchemeOps.destroy} for why that
 * sub-object's teardown reaches the whole client too).
 */
export class ContextOps {
    /** @internal */
    constructor(private readonly _c: EzClassifyClient) {}

    /** Audit a document and preserve the server's resolved Context envelope. */
    async audit(
        input: DocumentAssessmentInput,
    ): Promise<DocumentOperationResult<DocumentAuditReport>> {
        assertUnicode(input.text);
        return parseContextOperationResult<DocumentAuditReport>(
            await this._c._request<unknown>(
                'POST',
                this._c._ctxScopedPath('document/audit'),
                input,
            ),
            'required',
        );
    }

    /**
     * Record one decision on a guide finding and answer with the audit that
     * decision leads to.
     *
     * Every call goes to the wire and is never cached: the request is what puts
     * the decision in the runtime's audit log, and the result's `recorded` says
     * whether it got there. A decision is sent once. After a transport failure
     * the call rejects rather than send it again, since the server may already
     * have written the record; the caller decides whether to ask again.
     *
     * @param input - The document, the person deciding, and the decision
     */
    async decide(
        input: DocumentDecisionInput,
    ): Promise<DocumentOperationResult<DocumentDecisionResult>> {
        assertUnicode(input.text);
        return parseContextOperationResult<DocumentDecisionResult>(
            await this._c._requestRecording<unknown>(
                this._c._ctxScopedPath('document/decision'),
                input,
            ),
            'required',
        );
    }

    /**
     * Evaluate a trusted marking supplied as text, assertions or both.
     *
     * Every call goes to the wire and is never cached. The request is what puts
     * the decision in the runtime's audit record, against the artifact versions
     * that answered it, and a decision served from the client's memory would be
     * one the deployment cannot show anyone.
     */
    async checkAccess(
        target: MarkingInput,
        userAttributes: Record<string, unknown>,
        environment?: Record<string, unknown>,
    ): Promise<ContextOperationResult<AccessDecision>> {
        const path = this._c._ctxScopedPath('access/check');
        const body = {
            ...target,
            userAttributes,
            environment,
        };
        return parseContextOperationResult<AccessDecision>(
            await this._c._request<unknown>('POST', path, body),
            'forbidden',
        );
    }

    /** Describe requirements for a marking, assertions, or their merged target. */
    async accessRequirements(
        input: MarkingInput,
    ): Promise<ContextOperationResult<AccessRequirementsDescription>> {
        return this._request<AccessRequirementsDescription>(
            'access/describe-requirements',
            input,
        );
    }

    /**
     * Apply a directional crosswalk this Context declares.
     *
     * The result reports the treatment of every source assertion: what was
     * carried, what a reviewer has to decide, and what no mapping covers. A
     * prohibition stops the translation before the target scheme is touched and
     * the result says which one did it.
     *
     * @param input - Crosswalk id and the source marking or its assertions
     * @returns The translation under the resolved Context envelope
     */
    async translate(
        input: CrosswalkTranslationInput,
    ): Promise<ContextOperationResult<CrosswalkTranslationResult>> {
        return this._request<CrosswalkTranslationResult>(
            'crosswalk/translate',
            input,
        );
    }

    /**
     * Every crosswalk this Context holds, in declaration order. Empty when it
     * declares none.
     *
     * Each one names its source and target by the selectors `describeSchemes()`
     * reports, so a translation view bound to a scheme finds the crosswalk that
     * reads from it, and a crosswalk handbook renders the mappings and
     * selections a translation applies.
     *
     * The answer is a fixed property of the composition, so it goes through the
     * request cache: within the hour on an unpinned client, and for the life of
     * the entry on one pinned to a Context version. A client constructed with
     * `disableCache` asks the server every time.
     */
    async describeCrosswalks(): Promise<ContextCrosswalkDescriptor[]> {
        const path = this._c._ctxScopedPath('crosswalk/describe');
        // Not the Context envelope: this route answers `{ crosswalks }`
        // directly. The contract's response shape is checked inside the
        // request, so a malformed body rejects the entry rather than filing it.
        return this._c._cachedWire(
            'context.describeCrosswalks',
            path,
            null,
            async (signal) => {
                const wire = await this._c._request<{
                    crosswalks: ContextCrosswalkDescriptor[];
                }>('GET', path, undefined, signal);
                return wire.crosswalks;
            },
            { ttlMs: LONG_TTL_MS },
        );
    }

    private async _request<T>(
        suffix: string,
        body: unknown,
    ): Promise<ContextOperationResult<T>> {
        const response = await this._c._request<unknown>(
            'POST',
            this._c._ctxScopedPath(suffix),
            body,
        );
        return parseContextOperationResult<T>(response, 'forbidden');
    }
}

/** The `access/rules` response: the policy's rules and its own marking. */
interface AccessRuleList {
    rules: AccessRuleDescription[];
    marking?: string;
}

/**
 * Access-domain operations on a remote EzClassify REST API. Access via
 * `client.access.*`, and handed out as `ContextAdapter.access`.
 */
export class AccessOps implements RemoteAccessEngineAdapter {
    /** @internal */
    constructor(private readonly _c: EzClassifyClient) {}

    /**
     * Id of the scheme whose assertions this policy evaluates.
     *
     * The contract makes this a synchronous property because a local access
     * engine is handed its scheme at construction. A remote one learns it from
     * the resolved Context decomposition.
     *
     * Only a client that has resolved neither has nothing to answer with, and
     * that is the same state {@link SchemeOps.getScheme} refuses in: built but
     * never connected. Returning an empty string there would read as a real
     * id.
     *
     * @throws {EzClassifyError} When the client has resolved no composition
     */
    get schemeId(): string {
        const id =
            this._c._primaryState._activeProfile?.id ??
            this._c._contextDescription?.scheme.id;
        if (!id) {
            throw new EzClassifyError(
                'access.schemeId is unknown: this client has resolved no composition. ' +
                    'Use connectContext(), or call describeContext() first.',
                ErrorCodes.INVALID_INPUT,
            );
        }
        return id;
    }

    /**
     * Check whether a user's attributes satisfy the access requirements of
     * tagged data. The second argument is always the `userAttributes` map; the
     * target is the `dataAssertions` array. An assertion array is invalid in
     * place of `userAttributes` and is rejected.
     *
     * Every call goes to the wire and is never cached. The request is what puts
     * the decision in the runtime's audit record, against the artifact versions
     * that answered it, and a decision served from the client's memory would be
     * one the deployment cannot show anyone.
     */
    async check(
        dataAssertions: Assertion[],
        userAttributes: Record<string, unknown>,
        environment?: Record<string, unknown>,
    ): Promise<AccessDecision> {
        // The SchemeEngineAdapter surface types userAttributes as `unknown`,
        // so guard at runtime too: an assertion array is a target shape, and
        // silently folding it into the target would omit the required map.
        if (Array.isArray(userAttributes)) {
            throw new EzClassifyError(
                'access.check() userAttributes must be an object, not an assertion array',
                ErrorCodes.INVALID_INPUT,
            );
        }
        // The Context supplies the access policy and scheme, so the body is
        // payload only.
        // Wire contract (CtxAccessCheckRequestBody): the structured TARGET is
        // `assertions` and the SUBJECT is the `userAttributes` attribute map,
        // which the server reads exactly.
        const path = this._c._ctxScopedPath('access/check');
        const body = {
            assertions: dataAssertions,
            userAttributes,
            environment,
        };
        return this._c._requestEngine<AccessDecision>('POST', path, body);
    }

    /**
     * Describe every rule in the Context's access policy, in declared order.
     *
     * On a client with the request cache on, which is the default, a repeat
     * call is served from it and costs nothing: within the hour on an unpinned
     * client, and for the life of the entry on one pinned to a Context version,
     * where nothing expires. A client constructed with `disableCache` has no
     * cache to serve it, so there each call is its own round trip.
     */
    async describeAllAccessRules(): Promise<AccessRuleDescription[]> {
        return (await this._ruleList()).rules;
    }

    /**
     * The access policy document's own overall marking, or `undefined` when the
     * document declares none. Display only: the client carries the text and
     * never reads it.
     *
     * Read off the same response as {@link describeAllAccessRules}, so the two
     * share one cache entry and one round trip.
     */
    async describeAccessMarking(): Promise<string | undefined> {
        return (await this._ruleList()).marking;
    }

    /** The whole `access/rules` body, the one entry every rule read shares. */
    private _ruleList(): Promise<AccessRuleList> {
        const path = this._c._ctxScopedPath('access/rules');
        // Not `_requestEngine`: this route answers the rule list directly
        // rather than under the Context envelope its siblings use.
        //
        // The shape check runs inside the thunk so a malformed body rejects
        // the entry rather than settling it. Checking after the cache would
        // file the bad payload and throw for every later caller, and a pinned
        // client would never expire it.
        return this._c._cachedWire(
            'describeAllAccessRules',
            path,
            null,
            async (signal) => {
                const wire = await this._c._request<
                    Partial<AccessRuleList> | undefined
                >('GET', path, undefined, signal);
                if (!Array.isArray(wire?.rules)) {
                    throw new EzClassifyError(
                        'access/rules response is missing its `rules` array',
                        ErrorCodes.MALFORMED_RESPONSE,
                    );
                }
                // The presence check reads no types, and the marking is
                // handed to callers as text.
                if (
                    wire.marking !== undefined &&
                    typeof wire.marking !== 'string'
                ) {
                    throw new EzClassifyError(
                        'Malformed response from GET access/rules: /marking is not a string',
                        ErrorCodes.MALFORMED_RESPONSE,
                    );
                }
                return wire as AccessRuleList;
            },
            { ttlMs: LONG_TTL_MS },
        );
    }
}
