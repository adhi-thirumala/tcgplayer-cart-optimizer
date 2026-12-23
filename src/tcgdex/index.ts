import { Effect, Option, Schema } from 'effect';
import { storage } from '#imports';

/**
 * TCGdex (https://tcgdex.dev), an open card database, supplies the gameplay
 * text the catalog compares. TCGplayer's own card text is inconsistent between
 * printings of one card: misspelled attack names, rules text present on some
 * printings only, "None" versus an empty weakness.
 */
const API = 'https://api.tcgdex.net/v2/en';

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
  'localId', 'name', 'category', 'hp', 'types', 'stage', 'abilities', 'attacks', 'weaknesses',
  'resistances', 'retreat', 'trainerType', 'energyType', 'effect',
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

const card = (id: string) =>
  Effect.gen(function* () {
    const stored = unpackCard(id, yield* Effect.promise(() => storage.getItem<unknown>(cardKey(id))));
    if (Option.isSome(stored)) return stored.value;
    const fetched = yield* getJson(`/cards/${encodeURIComponent(id)}`, DexCard);
    yield* Effect.promise(() => storage.setItem(cardKey(id), packCard(fetched)));
    return fetched;
  });

/** New printings appear with each set, so name lookups are kept only while the background runs. */
const briefs = new Map<string, readonly Brief[]>();

/** Full cards from a TCGdex name search (substring, so the caller filters) that `wanted` accepts. */
export const cardPrintings = (name: string, wanted: (card: Brief) => boolean) =>
  Effect.gen(function* () {
    let found = briefs.get(name);
    if (!found) {
      found = yield* getJson(`/cards?name=${encodeURIComponent(name)}`, Brief);
      briefs.set(name, found);
    }
    return yield* Effect.forEach(found.filter(wanted), (b) => card(b.id), { concurrency: 4 });
  });
