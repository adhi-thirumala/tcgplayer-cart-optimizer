import { Array as Arr, Effect, Option } from 'effect';
import type { CartLine, Product, ProductId, Requirement } from '@/core/domain';
import type { DexCard } from '@/tcgdex';

/** Oversized cards and World Championship deck replicas, which are not tournament legal. */
const UNPLAYABLE_SETS: Record<string, true> = { 'Jumbo Cards': true, 'World Championship Decks': true };

export function isPlayableSingle(p: Product): boolean {
  return !p.sealed && !UNPLAYABLE_SETS[p.setName] && !/\bcode card\b/i.test(p.name);
}

/** Reminder text that some printings include and others omit; it must not stop two printings from matching. */
const REMINDERS = [
  /you may play only 1 supporter card during your turn\.?/g,
  /you may play any number of item cards during your turn\.?/g,
  /you may play only 1 stadium card during your turn\.[^.]*\.?([^.]*can't be played\.)?/g,
  /attach a pok[eé]mon tool to 1 of your pok[eé]mon that doesn't already have a pok[eé]mon tool attached\.?/g,
  /you can't have more than 1 ace spec card in your deck\.?/g,
  /pok[eé]mon (ex|v|vmax|vstar|gx) rule:[^.]*\.?/g,
];

const stripAccents = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** Lowercase with accents and punctuation removed, so "Pokémon" matches "Pokemon". */
function canonical(text: string): string {
  return stripAccents(text).replace(/[^a-z0-9]+/g, '');
}

function canonicalRules(text: string): string {
  return canonical(REMINDERS.reduce((t, reminder) => t.replace(reminder, ' '), stripAccents(text).replace(/[’‘]/g, "'")));
}

/** Products with equal keys are the same card for deck building. A product without gameplay text matches only itself. */
export function gameplayKey(p: Product): string {
  const t = p.text;
  if (t.cardType.length === 0 && t.attacks.length === 0 && t.rulesText === '') return `product:${p.productId}`;
  return JSON.stringify([
    canonical(p.cardName),
    t.cardType.map(canonical).sort(),
    canonical(t.stage ?? ''),
    canonical(t.hp ?? ''),
    t.energyType.map(canonical).sort(),
    canonicalRules(t.rulesText),
    t.attacks.map(canonical),
    canonical(t.weakness ?? ''),
    canonical(t.resistance ?? ''),
    canonical(t.retreatCost ?? ''),
  ]);
}

/** Collector number without zero padding or punctuation: "073" → "73", "TG05" → "TG5", "SVP 012" → "SVP12". */
function normalizeNumber(id: string): string {
  return id
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/\d+/g, (digits) => String(Number(digits)));
}

/** TCGplayer's "130/167" → printing 130 of a set with 167 numbered cards; "SWSH050" has no set size. */
function collectorNumber(product: Product): { readonly id: string; readonly setSize: number | null } | null {
  const [id = '', size] = (product.number ?? '').split('/');
  const normalized = normalizeNumber(id);
  if (normalized === '') return null;
  const digits = size?.match(/\d+/)?.[0];
  return { id: normalized, setSize: digits === undefined ? null : Number(digits) };
}

/** Gameplay identity of a TCGdex card; null when TCGdex holds no gameplay text for it yet. */
export function dexKey(card: DexCard): string | null {
  const abilities = card.abilities ?? [];
  const attacks = card.attacks ?? [];
  if (abilities.length === 0 && attacks.length === 0 && !card.effect) return null;
  const stats = (list: DexCard['weaknesses']) => (list ?? []).map((s) => canonical(`${s.type}${s.value ?? ''}`)).sort();
  return JSON.stringify([
    'dex',
    canonical(card.name),
    canonical(card.category),
    card.hp ?? null,
    canonical(card.stage ?? ''),
    (card.types ?? []).map(canonical).sort(),
    abilities.map((a) => [canonical(a.type ?? ''), canonical(a.name), canonicalRules(a.effect ?? '')]),
    attacks.map((a) => [
      (a.cost ?? []).map(canonical),
      canonical(a.name),
      canonical(String(a.damage ?? '')),
      canonicalRules(a.effect ?? ''),
    ]),
    stats(card.weaknesses),
    stats(card.resistances),
    card.retreat ?? null,
    canonical(card.trainerType ?? ''),
    canonical(card.energyType ?? ''),
    canonicalRules(card.effect ?? ''),
  ]);
}

/**
 * The TCGdex key of the card a product prints, found by name and collector
 * number (and set size when TCGplayer gives one). Reprints such as Prize Pack
 * cards carry their original number, so they resolve to the original card.
 * Null when no card, or cards with different text, match.
 */
function productDexKey(product: Product, cards: readonly DexCard[]): string | null {
  const number = collectorNumber(product);
  if (!number) return null;
  const name = canonical(product.cardName);
  const keys = new Set(
    cards
      .filter(
        (c) =>
          canonical(c.name) === name &&
          normalizeNumber(c.localId) === number.id &&
          (number.setSize === null || c.set.cardCount.official === number.setSize),
      )
      .map(dexKey),
  );
  const [key] = keys;
  return keys.size === 1 && key !== undefined ? key : null;
}

export interface CatalogSource<E> {
  readonly getProducts: (productIds: readonly ProductId[]) => Effect.Effect<readonly Product[], E>;
  readonly searchProducts: (query: string) => Effect.Effect<readonly Product[], E>;
  /** TCGdex cards from a search for `name` that `wanted` accepts. Its failures only lose TCGdex matching. */
  readonly cardPrintings: (
    name: string,
    wanted: (card: { readonly localId: string; readonly name: string }) => boolean,
  ) => Effect.Effect<readonly DexCard[], unknown>;
  /** Optional batched TCGdex lookup run in parallel with `searchProducts`; falls back to `cardPrintings` on failure. */
  readonly cardPrintingsBatch?: (names: readonly string[]) => Effect.Effect<ReadonlyMap<string, readonly DexCard[]>, unknown>;
}

export interface Catalog {
  readonly requirements: readonly Requirement[];
  readonly products: ReadonlyMap<ProductId, Product>;
}

/** How a product is compared: by TCGdex text when it resolves there, else by TCGplayer's text. */
interface Keys {
  readonly dex: string | null;
  readonly text: string;
}

/** TCGdex decides when both products resolve there; otherwise TCGplayer's text does, as before TCGdex. */
function sameCard(a: Keys, b: Keys): boolean {
  return a.dex !== null && b.dex !== null ? a.dex === b.dex : a.text === b.text;
}

interface Group {
  readonly id: string;
  readonly keys: Keys;
  readonly first: Product;
  readonly pinned: boolean;
  quantity: number;
  readonly inCart: Set<ProductId>;
}

/**
 * Turns the cart into requirements: copies needed of a card, satisfied by any
 * playable printing with identical gameplay text. A pinned product keeps
 * exactly its cart printing. A failed search falls back to the cart printings;
 * a failed TCGdex lookup falls back to TCGplayer's text.
 */
export const buildRequirements = Effect.fn('buildRequirements')(function* <E>(
  cart: readonly CartLine[],
  source: CatalogSource<E>,
  pinned: ReadonlySet<ProductId>,
) {
  const quantities = new Map<ProductId, number>();
  for (const line of cart) quantities.set(line.productId, (quantities.get(line.productId) ?? 0) + line.quantity);
  const products = new Map((yield* source.getProducts([...quantities.keys()])).map((p) => [p.productId, p]));
  const cartProducts = yield* Effect.forEach(quantities.keys(), (productId) => {
    const product = products.get(productId);
    return product ? Effect.succeed(product) : Effect.die(`TCGplayer returned no details for product ${productId}`);
  });

  const names = [...new Set(cartProducts.filter((p) => !pinned.has(p.productId)).map((p) => p.cardName))];
  const fetchAllSearches = Effect.forEach(
    names,
    (name) =>
      source.searchProducts(name).pipe(
        Effect.orElseSucceed((): readonly Product[] => []),
        Effect.map((results) => [name, results] as const),
      ),
    { concurrency: 'unbounded' },
  );
  const fetchDexBatch =
    names.length > 0 && source.cardPrintingsBatch
      ? source.cardPrintingsBatch(names).pipe(Effect.option)
      : Effect.succeed(Option.none<ReadonlyMap<string, readonly DexCard[]>>());

  // Run TCGplayer name searches and batched TCGdex GraphQL lookups concurrently.
  const [searchPairs, dexBatch] = yield* Effect.all([fetchAllSearches, fetchDexBatch], { concurrency: 'unbounded' });
  const found = new Map(
    Option.isSome(dexBatch)
      ? searchPairs.map(([name, results]) => [name, { results, cards: dexBatch.value.get(name) ?? [] }] as const)
      : yield* Effect.forEach(
          searchPairs,
          ([name, results]) =>
            Effect.gen(function* () {
              const named = canonical(name);
              const numbers = new Set(
                [...cartProducts, ...results].flatMap((p) => (canonical(p.cardName) === named ? (collectorNumber(p)?.id ?? []) : [])),
              );
              const cards =
                numbers.size === 0
                  ? []
                  : yield* source
                      .cardPrintings(name, (c) => canonical(c.name) === named && numbers.has(normalizeNumber(c.localId)))
                      .pipe(Effect.orElseSucceed((): readonly DexCard[] => []));
              return [name, { results, cards }] as const;
            }),
          { concurrency: 'unbounded' },
        ),
  );
  const keysOf = (p: Product): Keys => ({ dex: productDexKey(p, found.get(p.cardName)?.cards ?? []), text: gameplayKey(p) });

  const groups = new Map<string, Group>();
  for (const product of cartProducts) {
    const quantity = quantities.get(product.productId)!;
    const keys = keysOf(product);
    const id = pinned.has(product.productId) ? `pin:${product.productId}` : (keys.dex ?? keys.text);
    const group = groups.get(id);
    if (group) {
      group.quantity += quantity;
      group.inCart.add(product.productId);
    } else {
      groups.set(id, { id, keys, first: product, pinned: pinned.has(product.productId), quantity, inCart: new Set([product.productId]) });
    }
  }

  const pinnedIds = new Set([...groups.values()].filter((g) => g.pinned).flatMap((g) => [...g.inCart]));
  const requirements = [...groups.values()].flatMap((g): Requirement[] => {
    const candidates = new Set(g.inCart);
    if (!g.pinned) {
      for (const p of found.get(g.first.cardName)?.results ?? []) {
        if (isPlayableSingle(p) && sameCard(g.keys, keysOf(p))) {
          candidates.add(p.productId);
          if (!products.has(p.productId)) products.set(p.productId, p);
        }
      }
    }
    // A pinned product is never also a substitute inside another requirement.
    const allowed = g.pinned ? [...candidates] : [...candidates].filter((id) => !pinnedIds.has(id));
    if (!Arr.isArrayNonEmpty(allowed)) return [];
    const label = g.pinned ? `${g.first.cardName} ${g.first.number ?? ''} (${g.first.setName})`.replace(/\s+/g, ' ') : g.first.cardName;
    return [{ id: g.id, label, quantity: g.quantity, candidates: allowed, pinned: g.pinned }];
  });
  return { requirements, products } satisfies Catalog;
});
