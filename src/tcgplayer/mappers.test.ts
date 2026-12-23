import { describe, expect, it } from '@/effect-test';
import { Schema } from 'effect';
import { gameplayKey } from '@/catalog';
import { SellerId, SellerKey } from '@/core/domain';
import { RawListing, type RawSeller, cardNameOf, cardTextOf, toListing, toSeller } from './mappers';

describe('cardNameOf', () => {
  it.each([
    ['Dhelmise - 091/084', 'Dhelmise'],
    ["Black Belt's Training - 097/131 (Poke Ball Pattern)", "Black Belt's Training"],
    ['Bloodmoon Ursaluna ex - 141/167 - 2024 (Jesse Parker)', 'Bloodmoon Ursaluna ex'],
    ["Professor's Research [Professor Kukui] - 222", "Professor's Research"],
    ['Banette (31)', 'Banette'],
    ['Porygon-Z', 'Porygon-Z'],
  ])('%s → %s', (name, expected) => {
    expect(cardNameOf(name)).toBe(expected);
  });
});

describe('cardTextOf', () => {
  it('matches printings that spell a missing weakness and resistance "None" with ones that leave them empty', () => {
    const drakloak = {
      cardType: ['Pokemon'],
      stage: 'Stage 1',
      hp: '90',
      energyType: ['Dragon'],
      attack1: '[RP] Dragon Headbutt (70)',
      retreatCost: '1',
    };
    // Twilight Masquerade and Prismatic Evolutions as TCGplayer returns them.
    const twilight = cardTextOf({
      ...drakloak,
      description: '<strong> Ability — Recon Directive </strong> <br> Once during your turn, you may look at the top 2 cards of your deck.',
      weakness: 'None',
      resistance: 'None',
    });
    const prismatic = cardTextOf({
      ...drakloak,
      description: '<strong>Ability: Recon Directive</strong> Once during your turn, you may look at the top 2 cards of your deck.',
      weakness: null,
      resistance: null,
    });
    const product = (productId: number, text: typeof twilight) =>
      gameplayKey({ productId, cardName: 'Drakloak', text } as Parameters<typeof gameplayKey>[0]);
    expect(product(1, twilight)).toBe(product(2, prismatic));
  });
});

describe('RawListing', () => {
  const raw = (condition: string) => ({
    listingId: 1,
    productId: 2,
    productConditionId: 3,
    sellerId: '4',
    sellerKey: 'k',
    sellerName: 'S',
    price: 1,
    quantity: 1,
    condition,
    printing: 'Normal',
  });

  it('accepts suffixed condition labels and rejects unknown ones', () => {
    expect(Schema.decodeUnknownSync(RawListing)(raw('Near Mint Foil'))).toMatchObject({ condition: 'Near Mint', sellerId: 4 });
    expect(() => Schema.decodeUnknownSync(RawListing)(raw('Mint'))).toThrow();
  });

  it('makes a listing Direct only while Direct holds copies of its SKU', () => {
    const decode = (directInventory: number) =>
      toListing(Schema.decodeUnknownSync(RawListing)({ ...raw('Near Mint'), directListing: true, directInventory }));
    expect(decode(3)).toMatchObject({ direct: true, directStock: 3 });
    expect(decode(0)).toMatchObject({ direct: false, directStock: 0 });
  });

  it('keys a custom listing by its link id, which adding it to the cart needs', () => {
    const decode = (extra: object) => toListing(Schema.decodeUnknownSync(RawListing)({ ...raw('Near Mint'), ...extra }));
    expect(decode({ listingType: 'custom', customData: { linkId: 'nu-VjFIcmxg1', images: [] } }).customListingKey).toBe('nu-VjFIcmxg1');
    expect(decode({ listingType: 'standard', customData: { images: [] } }).customListingKey).toBeNull();
  });
});

describe('toSeller', () => {
  const raw = (options: RawSeller['sellerShippingOptions']): RawSeller => ({
    sellerId: SellerId.make(1),
    sellerKey: SellerKey.make('k'),
    displayName: 'S',
    rating: 99.5,
    completedSalesRank: '1000+',
    sellerShippingOptions: options,
  });

  it('uses the standard option even when an expedited one is listed first', () => {
    const seller = toSeller(
      raw([
        { shippingMethodCode: 'TCGEXPEDITED', thresholdPrice: null, shippingPriceUnderThreshold: 6.99, shippingPriceOverThreshold: null },
        { shippingMethodCode: 'TCGFIRSTCLASS', thresholdPrice: 5, shippingPriceUnderThreshold: 1.49, shippingPriceOverThreshold: 0 },
      ]),
    );
    expect(seller?.shipping).toEqual({ _tag: 'Threshold', under: 1.49, over: 0, threshold: 5 });
  });

  it('treats a missing over-threshold price as flat-rate', () => {
    const seller = toSeller(
      raw([
        { shippingMethodCode: 'TCGFIRSTCLASS', thresholdPrice: 5, shippingPriceUnderThreshold: 1.49, shippingPriceOverThreshold: null },
      ]),
    );
    expect(seller?.shipping).toEqual({ _tag: 'Flat', price: 1.49 });
  });

  it('returns null for sellers without shipping options', () => {
    expect(toSeller(raw(null))).toBeNull();
  });
});
