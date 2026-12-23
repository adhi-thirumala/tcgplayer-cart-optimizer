import { describe, expect, it } from '@/effect-test';
import { Effect } from 'effect';
import { type CartLine, type Product, ProductId, SellerId } from '@/core/domain';
import type { DexCard } from '@/tcgdex';
import { cardTextOf, toProduct } from '@/tcgplayer/mappers';
import { type CatalogSource, buildRequirements, gameplayKey, isPlayableSingle } from './index';

// Shapes and text below are real TCGplayer search results (trimmed), including
// the formatting differences between printings that matching must survive.
const BBT_TEXT =
  "During this turn, attacks used by your Pokemon do 40 more damage to your opponent's Active Pokemon ex <em>(before applying Weakness and Resistance)</em>.";
const BBT_TEXT_ACCENTED =
  "During this turn, attacks used by your Pokémon do 40 more damage to your opponent's Active Pokémon ex (before applying Weakness and Resistance).";

function product(
  productId: number,
  productName: string,
  setName: string,
  attributes: Record<string, unknown>,
  extra: Partial<Product> = {},
): Product {
  return { ...toProduct({ productId: ProductId.make(productId), productName, setName, customAttributes: attributes }), ...extra };
}

const supporter = (description: string) => ({ cardType: ['Supporter'], description });
const banettePBL = {
  cardType: ['Pokemon'],
  stage: 'Stage 1',
  hp: '100',
  energyType: ['Psychic'],
  description:
    "<strong>Ability: Hide 'n' Sneak</strong> Prevent all effects of your opponent's Pokémon's attacks and Abilities done to this Pokémon.",
  attack1: '[2P] Shadow Claw (60)',
  weakness: 'Dx2',
  retreatCost: '1',
};
const banetteVIV = {
  cardType: ['Pokemon'],
  stage: 'Stage 1',
  hp: '90',
  energyType: ['Psychic'],
  description:
    "<strong>Ability — Curse of Devolution</strong><br>When you play this Pokémon from your hand to evolve 1 of your Pokémon during your turn, you may devolve 1 of your opponent's Benched Evolution Pokémon.",
  attack1: '[1P] Spooky Shot (40)',
  weakness: 'Dx2',
  resistance: 'F-30',
  retreatCost: '1',
};
const prismTower = {
  cardType: ['Stadium'],
  description: "Once during each player's turn, that player may discard 2 cards from their hand in order to draw a card.",
};

const catalog: Product[] = [
  product(623571, "Black Belt's Training - 144/159", 'SV09: Journey Together', supporter(BBT_TEXT_ACCENTED)),
  product(623570, "Black Belt's Training - 143/159", 'SV09: Journey Together', supporter(BBT_TEXT_ACCENTED)),
  product(610452, "Black Belt's Training - 097/131", 'SV: Prismatic Evolutions', supporter(BBT_TEXT)),
  product(610608, "Black Belt's Training - 097/131 (Poke Ball Pattern)", 'SV: Prismatic Evolutions', supporter(BBT_TEXT)),
  product(664825, "Black Belt's Training - 219", 'SV: Scarlet & Violet Promo Cards', supporter(BBT_TEXT)),
  product(637599, "Black Belt's Training - 2025 (Someone)", 'World Championship Decks', supporter(BBT_TEXT)),
  product(704791, 'Banette', 'ME05: Pitch Black', banettePBL),
  product(226472, 'Banette', 'SWSH04: Vivid Voltage', banetteVIV),
  product(564470, 'Banette', 'Jumbo Cards', banettePBL),
  product(693534, 'Prism Tower - 080/086', 'ME04: Chaos Rising', prismTower),
  product(693535, 'Prism Tower - 111/086', 'ME04: Chaos Rising', prismTower),
  product(704848, 'Dhelmise - 091/084', 'ME05: Pitch Black', {
    cardType: ['Pokemon'],
    hp: '120',
    attack1: '[G] Anchor Shot (50)',
    number: '091/084',
  }),
  product(704796, 'Dhelmise - 039/084', 'ME05: Pitch Black', {
    cardType: ['Pokemon'],
    hp: '120',
    attack1: '[G] Anchor Shot (50)',
    number: '039/084',
  }),
  product(900001, 'Mystery Promo', 'Miscellaneous Cards & Products', {}),
  product(900002, 'Mystery Promo (Stamped)', 'Miscellaneous Cards & Products', {}),
];
// Dragapult ex as TCGplayer lists it: its Twilight Masquerade printings carry the
// Tera rule and misspell "Phantom Dive"; the later reprints omit the rule.
const dragapult = (number: string, description: string, attack: string) => ({
  cardType: ['Pokemon'],
  stage: 'Stage 2',
  hp: '320',
  energyType: ['Dragon'],
  number,
  description,
  attack1: '[C] Jet Headbutt (70)',
  attack2: `[RP] ${attack} (200)<br>Put 6 damage counters on your opponent's Benched Pokémon in any way you like.`,
  retreatCost: '1',
});
const TERA = '<strong>Tera</strong> As long as this Pokémon is on your Bench, prevent all damage done to this Pokémon by attacks.';
const dragapults: Product[] = [
  product(550174, 'Dragapult ex - 130/167', 'SV06: Twilight Masquerade', dragapult('130/167', TERA, 'Phantom Drive')),
  product(550244, 'Dragapult ex - 200/167', 'SV06: Twilight Masquerade', dragapult('200/167', TERA, 'Phantom Drive')),
  product(619078, 'Dragapult ex - 130/167', 'Prize Pack Series Cards', dragapult('130/167', TERA, 'Phantom Drive')),
  product(610428, 'Dragapult ex - 073/131', 'SV: Prismatic Evolutions', dragapult('073/131', '', 'Phantom Dive')),
  product(610520, 'Dragapult ex - 165/131', 'SV: Prismatic Evolutions', dragapult('165/131', '', 'Phantom Dive')),
  product(675972, 'Dragapult ex', 'ME: Ascended Heroes', dragapult('160/217', '', 'Phantom Dive')),
  product(664901, 'Dragapult ex - 073/131', 'Jumbo Cards', dragapult('073/131', '', 'Phantom Dive')),
];
// TCGdex has the same text for every printing.
const dexDragapult = (id: string, localId: string, official: number): DexCard => ({
  id,
  localId,
  name: 'Dragapult ex',
  category: 'Pokemon',
  set: { cardCount: { official } },
  hp: 320,
  types: ['Dragon'],
  stage: 'Stage2',
  attacks: [
    { cost: ['Colorless'], name: 'Jet Headbutt', damage: 70 },
    {
      cost: ['Fire', 'Psychic'],
      name: 'Phantom Dive',
      damage: 200,
      effect: "Put 6 damage counters on your opponent's Benched Pokémon in any way you like.",
    },
  ],
  retreat: 1,
});
const dex: DexCard[] = [
  dexDragapult('sv06-130', '130', 167),
  dexDragapult('sv06-200', '200', 167),
  dexDragapult('sv08.5-073', '073', 131),
  dexDragapult('sv08.5-165', '165', 131),
  dexDragapult('me02.5-160', '160', 217),
];

const byId = new Map<number, Product>([...catalog, ...dragapults].map((p) => [p.productId, p]));
const get = (id: number) => byId.get(id)!;

function fakeSource(failSearchFor: string[] = [], dexDown = false): CatalogSource<string> & { searches: string[] } {
  const searches: string[] = [];
  return {
    searches,
    getProducts: (ids) => Effect.succeed(ids.map(get)),
    searchProducts: (query) =>
      Effect.suspend(() => {
        searches.push(query);
        return failSearchFor.includes(query)
          ? Effect.fail('search down')
          : Effect.succeed([...byId.values()].filter((p) => p.cardName.toLowerCase().includes(query.toLowerCase())));
      }),
    cardPrintings: (name, wanted) =>
      dexDown
        ? Effect.fail('TCGdex down')
        : Effect.succeed(dex.filter((c) => c.name.toLowerCase().includes(name.toLowerCase()) && wanted(c))),
  };
}

function line(productId: number, quantity: number): CartLine {
  return { productId: ProductId.make(productId), sellerId: SellerId.make(1), printing: 'Normal', quantity, price: 1, direct: false };
}

const noPins = new Set<ProductId>();

describe('gameplayKey', () => {
  it('matches printings whose text differs only in accents and markup', () => {
    expect(gameplayKey(get(623571))).toBe(gameplayKey(get(610452)));
  });

  it('ignores reminder text present on only some printings', () => {
    const withReminder = product(
      1,
      "Black Belt's Training",
      'X',
      supporter(`${BBT_TEXT}<br><br>You may play only 1 Supporter card during your turn.`),
    );
    expect(gameplayKey(withReminder)).toBe(gameplayKey(get(610452)));
  });

  it('separates same-named Pokémon with different attacks', () => {
    expect(gameplayKey(get(704791))).not.toBe(gameplayKey(get(226472)));
  });

  it('never merges products without gameplay text on name alone', () => {
    expect(gameplayKey(get(900001))).not.toBe(gameplayKey(get(900002)));
  });
});

describe('isPlayableSingle', () => {
  it('rejects jumbo, world-championship, code-card and sealed products', () => {
    expect(isPlayableSingle(get(564470))).toBe(false);
    expect(isPlayableSingle(get(637599))).toBe(false);
    expect(isPlayableSingle(product(2, 'Code Card - Journey Together Booster Pack', 'SV09: Journey Together', {}))).toBe(false);
    expect(isPlayableSingle(product(3, 'Journey Together Booster Box', 'SV09: Journey Together', {}, { sealed: true }))).toBe(false);
    expect(isPlayableSingle(get(704791))).toBe(true);
  });
});

describe('buildRequirements', () => {
  it.effect('merges cart printings of the same card into one requirement', () =>
    Effect.gen(function* () {
      const { requirements } = yield* buildRequirements([line(693534, 1), line(693535, 1)], fakeSource(), noPins);
      expect(requirements).toHaveLength(1);
      expect(requirements[0]).toMatchObject({ label: 'Prism Tower', quantity: 2, pinned: false });
      expect(requirements[0]!.candidates.map(Number).toSorted()).toEqual([693534, 693535]);
    }),
  );

  it.effect('finds substitutes across sets and excludes unplayable printings', () =>
    Effect.gen(function* () {
      const { requirements, products } = yield* buildRequirements([line(623571, 1)], fakeSource(), noPins);
      expect(requirements[0]!.candidates.map(Number).toSorted()).toEqual([610452, 610608, 623570, 623571, 664825]);
      expect(products.has(ProductId.make(664825))).toBe(true);
    }),
  );

  it.effect('keeps different cards that share a name apart', () =>
    Effect.gen(function* () {
      const { requirements } = yield* buildRequirements([line(704791, 4)], fakeSource(), noPins);
      expect(requirements[0]!.candidates.map(Number)).toEqual([704791]);
    }),
  );

  it.effect('splits a pinned printing into its own exact requirement', () =>
    Effect.gen(function* () {
      const { requirements } = yield* buildRequirements(
        [line(704848, 4), line(704796, 2)],
        fakeSource(),
        new Set([ProductId.make(704848)]),
      );
      const pinned = requirements.find((r) => r.pinned)!;
      const loose = requirements.find((r) => !r.pinned)!;
      expect(pinned).toMatchObject({ id: 'pin:704848', quantity: 4, candidates: [704848] });
      expect(pinned.label).toContain('091/084');
      expect(loose.quantity).toBe(2);
      expect(loose.candidates.map(Number)).toEqual([704796]);
    }),
  );

  it.effect('falls back to the cart printing when search fails', () =>
    Effect.gen(function* () {
      const { requirements } = yield* buildRequirements([line(693534, 2)], fakeSource(['Prism Tower']), noPins);
      expect(requirements[0]).toMatchObject({ quantity: 2, candidates: [693534] });
    }),
  );

  it.effect('searches each card name once', () =>
    Effect.gen(function* () {
      const source = fakeSource();
      yield* buildRequirements([line(693534, 1), line(693535, 1), line(623571, 1)], source, noPins);
      expect(source.searches.toSorted()).toEqual(["Black Belt's Training", 'Prism Tower']);
    }),
  );

  it.effect('matches printings by TCGdex text when TCGplayer text differs between them', () =>
    Effect.gen(function* () {
      const { requirements } = yield* buildRequirements([line(550174, 2), line(610428, 1)], fakeSource(), noPins);
      expect(requirements).toHaveLength(1);
      expect(requirements[0]!.quantity).toBe(3);
      expect(requirements[0]!.candidates.map(Number).toSorted()).toEqual([550174, 550244, 610428, 610520, 619078, 675972]);
    }),
  );

  it.effect('falls back to TCGplayer text when TCGdex is unreachable', () =>
    Effect.gen(function* () {
      const { requirements } = yield* buildRequirements([line(550174, 1)], fakeSource([], true), noPins);
      expect(requirements[0]!.candidates.map(Number).toSorted()).toEqual([550174, 550244, 619078]);
    }),
  );

  it.effect('uses cardPrintingsBatch in parallel with searchProducts and falls back to cardPrintings on batch failure', () =>
    Effect.gen(function* () {
      let restCalls = 0;
      const base = fakeSource();
      const batched: CatalogSource<string> = {
        ...base,
        cardPrintings: (name, wanted) => {
          restCalls++;
          return base.cardPrintings(name, wanted);
        },
        cardPrintingsBatch: (names) =>
          Effect.succeed(new Map(names.map((n) => [n, dex.filter((c) => c.name.toLowerCase().includes(n.toLowerCase()))]))),
      };
      const ok = yield* buildRequirements([line(550174, 2), line(610428, 1)], batched, noPins);
      expect(restCalls).toBe(0);
      expect(ok.requirements).toHaveLength(1);
      expect(ok.requirements[0]!.candidates.map(Number).toSorted()).toEqual([550174, 550244, 610428, 610520, 619078, 675972]);

      const failingBatch: CatalogSource<string> = {
        ...batched,
        cardPrintingsBatch: () => Effect.fail('graphql down'),
      };
      const fallback = yield* buildRequirements([line(550174, 2), line(610428, 1)], failingBatch, noPins);
      expect(restCalls).toBe(1);
      expect(fallback.requirements).toHaveLength(1);
      expect(fallback.requirements[0]!.candidates.map(Number).toSorted()).toEqual([550174, 550244, 610428, 610520, 619078, 675972]);
    }),
  );
});

describe('cardTextOf', () => {
  it('strips markup and drops empty attacks', () => {
    const text = cardTextOf({ description: 'A<br>B &amp; C', attack1: '[C] Hit (10)', attack2: null });
    expect(text.rulesText).toBe('A B & C');
    expect(text.attacks).toEqual(['[C] Hit (10)']);
  });
});
