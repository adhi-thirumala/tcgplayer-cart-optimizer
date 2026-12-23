import { Effect, Option, Schema } from 'effect';
import { storage } from '#imports';

/**
 * TCGdex (https://tcgdex.dev), an open card database, supplies the gameplay
 * text the catalog compares. TCGplayer's own card text is inconsistent between
 * printings of one card: misspelled attack names, rules text present on some
 * printings only, "None" versus an empty weakness.
 */
const API = 'https://api.tcgdex.net/v2/en';
const GRAPHQL = 'https://api.tcgdex.net/v2/graphql';
const GRAPHQL_BATCH = 20;
const CARD_FIELDS =
  'id localId name category set { cardCount { official } } hp types stage ' +
  'abilities { type name effect } attacks { cost name damage effect } ' +
  'weaknesses { type value } resistances { type value } retreat trainerType energyType effect';

export class TcgdexError extends Schema.TaggedError<TcgdexError>()('TcgdexError', { message: Schema.String }) {}

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Stat = Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ type: Schema.String, value: Text }))));

/** The fields of a TCGdex card that identify a printing and decide what it does in a game. */
export const DexCard = Schema.Struct({
  id: Schema.String,
  localId: Schema.String,
  name: Schema.String,
  category: Schema.String,
  set: Schema.Struct({ cardCount: Schema.Struct({ official: Schema.Number }) }),
  hp: Schema.optional(Schema.NullOr(Schema.Number)),
  types: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  stage: Text,
  abilities: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ type: Text, name: Schema.String, effect: Text })))),
  attacks: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          cost: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
          name: Schema.String,
          damage: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
          effect: Text,
        }),
      ),
    ),
  ),
  weaknesses: Stat,
  resistances: Stat,
  retreat: Schema.optional(Schema.NullOr(Schema.Number)),
  trainerType: Text,
  energyType: Text,
  effect: Text,
});
export type DexCard = typeof DexCard.Type;

const Brief = Schema.Array(Schema.Struct({ id: Schema.String, localId: Schema.String, name: Schema.String }));
type Brief = (typeof Brief.Type)[number];

const getJson = <S extends Schema.Top & { readonly DecodingServices: never }>(path: string, schema: S) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(`${API}${path}`);
      if (!response.ok) throw new Error(`TCGdex answered ${response.status} for ${path}`);
      return (await response.json()) as unknown;
    },
    catch: (cause) => new TcgdexError({ message: cause instanceof Error ? cause.message : String(cause) }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError((error) => (error instanceof TcgdexError ? error : new TcgdexError({ message: error.message }))),
  );

/** Printed card text never changes, so a fetched card is stored for good. */
const cardKey = (id: string) => `local:tcgdex:${id}` as const;

// Persistent wire format: append fields only. The storage key already carries the id.
const fields = [
  'localId',
  'name',
  'category',
  'hp',
  'types',
  'stage',
  'abilities',
  'attacks',
  'weaknesses',
  'resistances',
  'retreat',
  'trainerType',
  'energyType',
  'effect',
] as const satisfies readonly (keyof DexCard)[];

export function packCard(card: DexCard) {
  const values: unknown[] = [card.set.cardCount.official];
  for (const field of fields) values.push(card[field] ?? null);
  while (values.at(-1) === null) values.pop();
  return values;
}

const decodeCard = Schema.decodeUnknownOption(DexCard);

export function unpackCard(id: string, value: unknown) {
  if (!Array.isArray(value)) return decodeCard(value); // Previously stored full cards.
  const card: Record<string, unknown> = { id, set: { cardCount: { official: value[0] } } };
  for (const [i, field] of fields.entries()) {
    if (value[i + 1] != null) card[field] = value[i + 1];
  }
  return decodeCard(card);
}

const saveCards = (cards: readonly DexCard[]) =>
  cards.length === 0
    ? Effect.void
    : Effect.promise(() => storage.setItems(cards.map((c) => ({ key: cardKey(c.id), value: packCard(c) })))).pipe(Effect.ignore);

/** New printings appear with each set, so name lookups are kept only while the background runs. */
const briefs = new Map<string, readonly Brief[]>();
const byName = new Map<string, readonly DexCard[]>();

/** Full cards from a TCGdex name search (substring, so the caller filters) that `wanted` accepts. */
export const cardPrintings = (name: string, wanted: (card: Brief) => boolean) =>
  Effect.gen(function* () {
    const cached = byName.get(name);
    if (cached) return cached.filter(wanted);
    let found = briefs.get(name);
    if (!found) {
      found = yield* getJson(`/cards?name=${encodeURIComponent(name)}`, Brief);
      briefs.set(name, found);
    }
    const ids = [...new Set(found.filter(wanted).map((b) => b.id))];
    if (ids.length === 0) return [] as DexCard[];
    const stored = yield* Effect.promise(() => storage.getItems(ids.map(cardKey)));
    const resolved = new Map<string, DexCard>();
    const missing: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const card = unpackCard(id, stored[i]?.value);
      if (Option.isSome(card)) resolved.set(id, card.value);
      else missing.push(id);
    }
    if (missing.length > 0) {
      const fetched = yield* Effect.forEach(missing, (id) => getJson(`/cards/${encodeURIComponent(id)}`, DexCard), {
        concurrency: 8,
      });
      for (const c of fetched) resolved.set(c.id, c);
      yield* saveCards(fetched);
    }
    return ids.flatMap((id) => {
      const c = resolved.get(id);
      return c ? [c] : [];
    });
  });

const fetchGraphqlChunk = (names: readonly string[]) =>
  Effect.tryPromise({
    try: async () => {
      const aliases = names.map((name, i) => `c${i}: cards(filters: { name: ${JSON.stringify(name)} }) { ${CARD_FIELDS} }`).join(' ');
      const response = await fetch(GRAPHQL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: `{ ${aliases} }` }),
      });
      if (!response.ok) throw new Error(`TCGdex GraphQL answered ${response.status}`);
      const json = (await response.json()) as { data?: Record<string, unknown>; errors?: unknown[] };
      if ((Array.isArray(json.errors) && json.errors.length > 0) || !json.data || typeof json.data !== 'object') {
        throw new Error('TCGdex GraphQL returned errors or no data');
      }
      return json.data;
    },
    catch: (cause) => new TcgdexError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });

/**
 * Fetches every printing for a batch of card names in a few GraphQL requests
 * instead of one REST brief + N individual card requests per name.
 */
export const cardPrintingsBatch = (names: readonly string[]) =>
  Effect.gen(function* () {
    const out = new Map<string, readonly DexCard[]>();
    const missing: string[] = [];
    for (const name of new Set(names)) {
      const cached = byName.get(name);
      if (cached) out.set(name, cached);
      else missing.push(name);
    }
    if (missing.length === 0) return out;
    const chunks = Array.from({ length: Math.ceil(missing.length / GRAPHQL_BATCH) }, (_, i) =>
      missing.slice(i * GRAPHQL_BATCH, (i + 1) * GRAPHQL_BATCH),
    );
    const results = yield* Effect.forEach(chunks, fetchGraphqlChunk, { concurrency: 4 });
    const toSave = new Map<string, DexCard>();
    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c]!;
      const data = results[c]!;
      for (let i = 0; i < chunk.length; i++) {
        const name = chunk[i]!;
        const raw = data[`c${i}`];
        const cards: DexCard[] = [];
        if (Array.isArray(raw)) {
          for (const item of raw) {
            const decoded = decodeCard(item);
            if (Option.isSome(decoded)) {
              cards.push(decoded.value);
              toSave.set(decoded.value.id, decoded.value);
            }
          }
        }
        byName.set(name, cards);
        out.set(name, cards);
      }
    }
    yield* saveCards([...toSave.values()]);
    return out;
  });
