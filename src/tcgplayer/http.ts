import { Context, Effect, Layer, Predicate, Schedule, Schema } from 'effect';
import { FetchHttpClient, HttpClient, type HttpClientError, type HttpClientRequest, HttpClientResponse } from 'effect/http';

export class TcgError extends Schema.TaggedError<TcgError>()('TcgError', { message: Schema.String }) {}

/**
 * TCGplayer's APIs answer only requests that carry the www.tcgplayer.com origin
 * and cookies, so they run in the content script. Firefox gives content scripts
 * an extension-principal `fetch`; `content.fetch` sends the request as the page.
 */
declare const content: { fetch?: typeof fetch } | undefined;
const pageFetch: typeof fetch =
  typeof content !== 'undefined' && typeof content?.fetch === 'function' ? content.fetch.bind(content) : fetch.bind(globalThis);

/**
 * Per-host adaptive concurrency limits. `mp-search-api` and `mpapi` are separate
 * hosts, so seller shipping batches never contend with listing pages. Search
 * starts at 32 (~2x throughput over 16 with generous headroom under server limits)
 * and halves on 429/5xx or transient envelope errors before ramping back.
 */
const SEARCH_POOL_MAX = 32;
const SEARCH_POOL_MIN = 8;
const SELLER_POOL_MAX = 12;
const SELLER_POOL_MIN = 4;
const OTHER_POOL_MAX = 8;
const OTHER_POOL_MIN = 2;

export class ConcurrencyPool {
  private active = 0;
  private limit: number;
  private streak = 0;
  private cooldownUntil = 0;
  private cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private readonly max: number,
    private readonly min: number = max,
  ) {
    this.limit = max;
  }

  get currentLimit() {
    return this.limit;
  }

  private drain() {
    const waitMs = this.cooldownUntil - Date.now();
    if (waitMs > 0) {
      if (this.waiters.length > 0 && this.cooldownTimer === undefined) {
        this.cooldownTimer = setTimeout(() => {
          this.cooldownTimer = undefined;
          this.drain();
        }, waitMs);
      }
      return;
    }
    while (this.active < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      this.active++;
      next();
    }
  }

  readonly acquire = Effect.callback<void>((resume) => {
    if (this.active < this.limit && Date.now() >= this.cooldownUntil) {
      this.active++;
      resume(Effect.void);
      return;
    }
    let settled = false;
    const wake = () => {
      settled = true;
      resume(Effect.void);
    };
    this.waiters.push(wake);
    this.drain();
    return Effect.sync(() => {
      if (settled) {
        this.active--;
        this.drain();
        return;
      }
      const i = this.waiters.indexOf(wake);
      if (i >= 0) this.waiters.splice(i, 1);
      if (this.waiters.length === 0 && this.cooldownTimer !== undefined) {
        clearTimeout(this.cooldownTimer);
        this.cooldownTimer = undefined;
      }
    });
  });

  readonly release = Effect.sync(() => {
    this.active--;
    this.drain();
  });

  readonly onSuccess = () => {
    if (this.limit >= this.max) return;
    if (++this.streak >= 8) {
      this.streak = 0;
      this.limit = Math.min(this.max, this.limit + 1);
      this.drain();
    }
  };

  readonly onThrottle = (cooldownMs = 0) => {
    this.streak = 0;
    if (this.limit > this.min) this.limit = Math.max(this.min, Math.floor(this.limit / 2));
    if (cooldownMs > 0) this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + cooldownMs);
  };

  readonly withPermit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) => restore(this.acquire).pipe(Effect.andThen(Effect.ensuring(restore(effect), this.release))));
}

const Envelope = <S extends Schema.Top>(result: S) =>
  Schema.Struct({
    errors: Schema.optional(Schema.NullOr(Schema.Union([Schema.Array(Schema.Unknown), Schema.Record(Schema.String, Schema.Unknown)]))),
    results: Schema.optional(Schema.NullOr(Schema.Array(result))),
  });
interface Envelope<A> {
  readonly errors?: ReadonlyArray<unknown> | { readonly [key: string]: unknown } | null | undefined;
  readonly results?: ReadonlyArray<A> | null | undefined;
}

/** TCGplayer reports some failures with a 200 and a non-empty `errors`. */
export function envelopeErrors(errors: Envelope<unknown>['errors']): string | null {
  if (!errors) return null;
  const list = Array.isArray(errors) ? errors : Object.values(errors);
  if (list.length === 0) return null;
  return list.map((e) => (Predicate.hasProperty(e, 'message') ? String(e.message) : JSON.stringify(e))).join('; ');
}

export class TcgHttp extends Context.Service<
  TcgHttp,
  {
    /** Runs `request` and decodes its JSON body; `endpoint` names it in errors. */
    json<S extends Schema.Top>(
      endpoint: string,
      request: HttpClientRequest.HttpClientRequest,
      schema: S,
    ): Effect.Effect<S['Type'], TcgError, S['DecodingServices']>;
    /** The envelope as decoded, for callers that read `errors` themselves. */
    envelope<S extends Schema.Top>(
      endpoint: string,
      request: HttpClientRequest.HttpClientRequest,
      result: S,
    ): Effect.Effect<Envelope<S['Type']>, TcgError, S['DecodingServices']>;
    /** The first result of an enveloped response; fails on reported errors or no result. */
    first<S extends Schema.Top>(
      endpoint: string,
      request: HttpClientRequest.HttpClientRequest,
      result: S,
    ): Effect.Effect<S['Type'], TcgError, S['DecodingServices']>;
    /** Raw `results[0]` from an enveloped JSON response (caller validates fields directly). */
    firstRaw(endpoint: string, request: HttpClientRequest.HttpClientRequest): Effect.Effect<unknown, TcgError>;
    /** Runs `request` for its effect and ignores the body. */
    send(endpoint: string, request: HttpClientRequest.HttpClientRequest): Effect.Effect<void, TcgError>;
  }
>()('tcgplayer/TcgHttp') {
  static layerWithFetch(fetchImpl: typeof fetch) {
    return Layer.effect(
      TcgHttp,
      Effect.gen(function* () {
        const searchPool = new ConcurrencyPool(SEARCH_POOL_MAX, SEARCH_POOL_MIN);
        const sellerPool = new ConcurrencyPool(SELLER_POOL_MAX, SELLER_POOL_MIN);
        const otherPool = new ConcurrencyPool(OTHER_POOL_MAX, OTHER_POOL_MIN);
        const poolFor = (url: string) =>
          url.includes('mp-search-api.tcgplayer.com') ? searchPool : url.includes('mpapi.tcgplayer.com') ? sellerPool : otherPool;

        // Acquire per-host permits inside retryTransient so backoff sleeps never hold slots.
        const client = (yield* HttpClient.HttpClient).pipe(
          HttpClient.filterStatusOk,
          HttpClient.transform((effect, request) => {
            const pool = poolFor(request.url);
            return pool.withPermit(
              effect.pipe(
                Effect.tap(() => Effect.sync(pool.onSuccess)),
                Effect.tapError((cause) =>
                  Effect.sync(() => {
                    if (
                      cause.reason._tag === 'StatusCodeError' &&
                      (cause.reason.response.status === 429 || cause.reason.response.status === 503)
                    ) {
                      pool.onThrottle(cause.reason.response.status === 429 ? 1000 : 250);
                    }
                  }),
                ),
              ),
            );
          }),
          HttpClient.retryTransient({ schedule: Schedule.exponential('500 millis').pipe(Schedule.jittered), times: 5 }),
          // TCGplayer's CORS policy rejects the `b3` and `traceparent` headers.
          HttpClient.transformResponse(Effect.provideService(HttpClient.TracerPropagationEnabled, false)),
        );

        // A rejected status keeps the start of its body: that is where TCGplayer says why.
        const failed =
          (endpoint: string) => (cause: HttpClientError.HttpClientError | Schema.SchemaError | { readonly message: string }) => {
            const message = `TCGplayer ${endpoint} failed: ${cause.message}`;
            const response = 'reason' in cause && cause.reason._tag === 'StatusCodeError' ? cause.reason.response : undefined;
            return (
              response
                ? response.text.pipe(
                    Effect.map((body) => `${message}: ${body.slice(0, 300)}`),
                    Effect.orElseSucceed(() => message),
                  )
                : Effect.succeed(message)
            ).pipe(Effect.flatMap((full) => Effect.fail(new TcgError({ message: full }))));
          };

        const json = <S extends Schema.Top>(endpoint: string, request: HttpClientRequest.HttpClientRequest, schema: S) =>
          client.execute(request).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)), Effect.catch(failed(endpoint)));

        const envelope = <S extends Schema.Top>(endpoint: string, request: HttpClientRequest.HttpClientRequest, result: S) =>
          json(endpoint, request, Envelope(result));

        const transientEnvelopeSchedule = Schedule.exponential('250 millis');
        // TCGplayer's Kestrel gateway wraps transient Elasticsearch 5xx/429 glitches inside HTTP 200 envelopes.
        const isTransientEnvelope = (message: string) =>
          message.endsWith('response had no results') || /Status:\s*(429|5\d\d)\b|exceptional case occurred/i.test(message);

        const first = <S extends Schema.Top>(endpoint: string, request: HttpClientRequest.HttpClientRequest, result: S) =>
          envelope(endpoint, request, result).pipe(
            Effect.flatMap(({ errors, results }) => {
              const reported = envelopeErrors(errors);
              if (reported) {
                if (isTransientEnvelope(reported)) poolFor(request.url).onThrottle(250);
                return failed(endpoint)({ message: reported });
              }
              const value = results?.[0];
              if (value === undefined) {
                poolFor(request.url).onThrottle(250);
                return failed(endpoint)({ message: 'response had no results' });
              }
              return Effect.succeed(value);
            }),
            Effect.retry({ schedule: transientEnvelopeSchedule, times: 3, while: (err) => isTransientEnvelope(err.message) }),
          );

        const firstRaw = (endpoint: string, request: HttpClientRequest.HttpClientRequest) =>
          client.execute(request).pipe(
            Effect.flatMap((response) => response.json),
            Effect.catch(failed(endpoint)),
            Effect.flatMap((body) => {
              if (!body || typeof body !== 'object') return failed(endpoint)({ message: 'expected JSON object' });
              const env = body as Envelope<unknown>;
              const reported = envelopeErrors(env.errors);
              if (reported) {
                if (isTransientEnvelope(reported)) poolFor(request.url).onThrottle(250);
                return failed(endpoint)({ message: reported });
              }
              const value = Array.isArray(env.results) ? env.results[0] : undefined;
              if (value === undefined) {
                poolFor(request.url).onThrottle(250);
                return failed(endpoint)({ message: 'response had no results' });
              }
              return Effect.succeed(value);
            }),
            Effect.retry({ schedule: transientEnvelopeSchedule, times: 3, while: (err) => isTransientEnvelope(err.message) }),
          );

        const send = (endpoint: string, request: HttpClientRequest.HttpClientRequest) =>
          client.execute(request).pipe(Effect.asVoid, Effect.catch(failed(endpoint)));

        return TcgHttp.of({ json, envelope, first, firstRaw, send });
      }),
    ).pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)),
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: 'include' })),
    );
  }

  static readonly layer = TcgHttp.layerWithFetch(pageFetch);
}
