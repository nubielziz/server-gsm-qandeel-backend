// Unit tests of the pure side of preparing a run (feature 31, plan 31 sections 3.2, 3.5 and 6.1; decision 083): which naming rules a
// service gets (correction 1 after the merge), and the row a run stores for a service: ready and ticked, waiting for a person, or blocked
// by the facts of now.
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import { floorPrice } from '@src/modules/catalog';
import { nameAll } from '@src/modules/storefront/publish/domain/naming';
import {
  type DraftDetected,
  type DraftRowInput,
  buildDraftRow,
  namingTypeOf,
} from '@src/modules/storefront/publish/domain/publish-draft';
import type { PriceNow, PublishFacts } from '@src/modules/storefront/publish/domain/publish-item';

const m = (value: string) => Money.of(value);

/** The service now: cost 10.0000, floor 10.00 (the cost, decision 081), no typed shop price: the shop sells at the cost (decision 083). */
function price(overrides: Partial<PriceNow> = {}): PriceNow {
  return { cost: m('10'), floor: floorPrice(m('10'), false), typed: null, ...overrides };
}

const FACTS: PublishFacts = {
  listed: false,
  serviceStatus: 'active',
  serviceType: 'imei',
  fulfillment: 'auto',
  categoryActive: true,
  categoryName: 'Carrier unlock',
  categoryAllowedGroupIds: [],
  retailGroupId: 4,
  supply: 'ok',
};

/** Names one row alone, as the preparer does for a batch of one. */
function naming(name: string) {
  const [named] = nameAll([{ name, type: 'imei', group: 'Carrier unlock' }]);
  return named!;
}

function input(overrides: Partial<DraftRowInput> = {}): DraftRowInput {
  return {
    serviceId: 5,
    named: naming('AT&T USA Premier Unlock'),
    assigned: { slug: 'att-usa-premier-unlock', suffixed: false },
    facts: FACTS,
    price: price(),
    ...overrides,
  };
}

const DETECTED: DraftDetected = {
  title: 'AT&T USA Premier Unlock',
  slug: 'att-usa-premier-unlock',
  brand: '',
  brandKind: null,
  carrier: 'AT&T',
  country: 'US',
};

describe('namingTypeOf: which naming rules a service gets', () => {
  it('names an imei service, and a server service with a main-box field, by the IMEI rules', () => {
    expect(namingTypeOf('imei', false)).toBe('imei');
    expect(namingTypeOf('server', true)).toBe('imei');
    expect(namingTypeOf('remote', true)).toBe('imei');
  });

  it('names the others by their own type, and an unknown type as a server', () => {
    expect(namingTypeOf('server', false)).toBe('server');
    expect(namingTypeOf('remote', false)).toBe('remote');
    expect(namingTypeOf('file', false)).toBe('file');
    expect(namingTypeOf('other', false)).toBe('server');
  });

  it('keeps the carrier and the device brand of a server service that has a main box (the plan correction)', () => {
    const name = 'Unlock AT&T USA Apple iPhone Clean';
    const asServer = nameAll([{ name, type: namingTypeOf('server', false), group: 'Carrier unlock' }])[0]!;
    const asBoxed = nameAll([{ name, type: namingTypeOf('server', true), group: 'Carrier unlock' }])[0]!;
    expect(asServer).toMatchObject({ carrier: '', brand: 'Carrier unlock', brandKind: 'tool' });
    expect(asBoxed).toMatchObject({ carrier: 'AT&T', brand: 'Apple', brandKind: 'device' });
  });
});

describe('buildDraftRow', () => {
  it('stores what the naming found, as detected and as the row, at the cost, ready and ticked', () => {
    const row = buildDraftRow(input());
    expect(row).toEqual({
      serviceId: 5,
      detected: DETECTED,
      title: 'AT&T USA Premier Unlock',
      slug: 'att-usa-premier-unlock',
      slugSource: 'auto',
      brand: '',
      carrier: 'AT&T',
      country: 'US',
      existingPrice: null,
      cost: '10.0000',
      floorPrice: '10.0000',
      state: 'ready',
      blockedReason: null,
      flags: ['no_brand'],
      included: true,
    });
  });

  it('adds slug_suffixed to a slug that got a suffix', () => {
    const row = buildDraftRow(input({ assigned: { slug: 'att-usa-premier-unlock-2', suffixed: true } }));
    expect(row.slug).toBe('att-usa-premier-unlock-2');
    expect(row.detected.slug).toBe('att-usa-premier-unlock-2');
    expect(row.flags).toEqual(['slug_suffixed', 'no_brand']);
    expect(row.state).toBe('ready');
  });

  it('waits in review, unticked, when a hard flag is set, and shows the typed price it keeps', () => {
    const row = buildDraftRow(
      input({
        named: { ...naming('AT&T USA Premier Unlock'), flags: ['duplicate_name'] },
        price: price({ typed: m('20') }),
      }),
    );
    expect(row).toMatchObject({ state: 'review', included: false, existingPrice: '20.0000' });
    expect(row.flags).toEqual(['duplicate_name', 'price_kept']);
  });

  it('is blocked and unticked by the facts of now', () => {
    const row = buildDraftRow(input({ facts: { ...FACTS, categoryActive: false } }));
    expect(row).toMatchObject({ state: 'blocked', blockedReason: 'category_inactive', included: false });
  });

  it('is blocked price_missing with the detail flag when the service has no cost and no typed price', () => {
    const row = buildDraftRow(input({ price: price({ cost: m('0'), floor: floorPrice(m('0'), false) }) }));
    expect(row).toMatchObject({ state: 'blocked', blockedReason: 'price_missing', included: false });
    expect(row.flags).toContain('no_cost');
    // A typed price is a price, even at a cost of 0.
    expect(buildDraftRow(input({ price: price({ cost: m('0'), typed: m('4') }) })).state).toBe('ready');
  });

  it('has no title for a name with no Latin word: blocked title_missing', () => {
    const named = naming('\u0627\u0644\u062e\u062f\u0645\u0629');
    const row = buildDraftRow(input({ named, assigned: { slug: '', suffixed: false } }));
    expect(row).toMatchObject({ title: '', slug: '', state: 'blocked', blockedReason: 'title_missing' });
  });
});
