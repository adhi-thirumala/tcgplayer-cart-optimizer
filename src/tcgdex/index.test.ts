import { expect, it } from '@/effect-test';
import { Option } from 'effect';
import { type DexCard, packCard, unpackCard } from './index';

it('reads both storage formats and rejects incomplete records', () => {
  const card: DexCard = {
    id: 'base1-58',
    localId: '58',
    name: 'Pikachu',
    category: 'Pokemon',
    set: { cardCount: { official: 102 } },
    hp: 40,
    types: ['Lightning'],
    stage: 'Basic',
    attacks: [{ name: 'Gnaw', damage: 10, cost: ['Colorless'] }],
    weaknesses: [{ type: 'Fighting', value: '×2' }],
    retreat: 0,
  };
  const packed = JSON.stringify(packCard(card));
  expect(packed.length).toBeLessThan(JSON.stringify(card).length);
  expect(unpackCard(card.id, JSON.parse(packed))).toEqual(Option.some(card));
  expect(unpackCard(card.id, card)).toEqual(Option.some(card));
  expect(unpackCard(card.id, [102])).toEqual(Option.none());
});
