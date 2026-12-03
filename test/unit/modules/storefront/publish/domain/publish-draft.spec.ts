// Unit tests of the pure side of preparing a run (feature 31, plan 31 sections 3.2, 3.5 and 6.1; decisions 083 and 085): which naming rules
// a service gets (correction 1 after the merge), the title and address a row falls back to, and the row a run stores for a service: ready
// and ticked, or blocked by the facts of now.
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import { floorPrice } from '@src/modules/catalog';
import { SLUG_MAX_LENGTH, isSlug } from '@src/modules/storefront/domain/slug';
import { assignSlugs, nameAll } from '@src/modules/storefront/publish/domain/naming';
import {
  type DraftDetected,
  type DraftRowInput,
  buildDraftRow,
  namingTypeOf,
  withNameFallback,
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
    expect(namingTypeOf('rent', true)).toBe('imei');
  });

  it('names the others by their own type, and an unknown type as a server', () => {
    expect(namingTypeOf('server', false)).toBe('server');
    expect(namingTypeOf('remote', false)).toBe('remote');
    expect(namingTypeOf('file', false)).toBe('file');
    expect(namingTypeOf('rent', false)).toBe('rent');
    expect(namingTypeOf('other', false)).toBe('server');
  });

  it('names a rent service by the server rules, word for word as a server service (decision 087)', () => {
    const rows = [
      { name: 'UnlockTool 6 hours', group: 'Tool rental' },
      { name: 'Chimera Tool 1 day licence', group: 'Tool rental' },
    ];
    const asServer = nameAll(rows.map((row) => ({ ...row, type: namingTypeOf('server', false) })));
    const asRent = nameAll(rows.map((row) => ({ ...row, type: namingTypeOf('rent', false) })));
    expect(asRent).toEqual(asServer);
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

  it('is ready and ticked with a flag that held a row before decision 085, and shows the typed price it keeps', () => {
    const row = buildDraftRow(
      input({
        named: { ...naming('AT&T USA Premier Unlock'), flags: ['duplicate_name'] },
        price: price({ typed: m('20') }),
      }),
    );
    expect(row).toMatchObject({ state: 'ready', included: true, blockedReason: null, existingPrice: '20.0000' });
    expect(row.flags).toEqual(['duplicate_name', 'price_kept']);
  });

  it('publishes a title over 200 characters whole, flagged title_long, with a slug cut within the limit (decision 085)', () => {
    const long = `Unlock ${'Samsung Galaxy S24 Ultra '.repeat(13)}Premium`.trim();
    expect(long.length).toBeGreaterThan(300);
    const named = naming(long);
    expect(named.title.length).toBeGreaterThan(200);
    const [assigned] = assignSlugs([{ id: 5, slugBase: named.slugBase }], []);
    const row = buildDraftRow(input({ named, assigned: assigned! }));
    expect(row).toMatchObject({ state: 'ready', included: true, blockedReason: null, title: named.title });
    expect(row.flags).toContain('title_long');
    expect(row.slug.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(isSlug(row.slug)).toBe(true);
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

  it('titles a name with no Latin word by its service name, not blocked title_missing (decision 085)', () => {
    const arabic = '\u0627\u0644\u062e\u062f\u0645\u0629';
    const named = withNameFallback(naming(arabic), { serviceId: 5, serviceName: arabic, supplierName: null });
    const [assigned] = assignSlugs([{ id: 5, slugBase: named.slugBase }], []);
    const row = buildDraftRow(input({ named, assigned: assigned! }));
    expect(row).toMatchObject({
      title: arabic,
      slug: 'service-5',
      state: 'ready',
      blockedReason: null,
      included: true,
    });
  });
});

describe('withNameFallback (decision 085: no empty title, no missing address)', () => {
  const arabic = '\u0627\u0644\u062e\u062f\u0645\u0629';

  it('keeps a row the naming titled as it is', () => {
    const named = naming('AT&T USA Premier Unlock');
    expect(withNameFallback(named, { serviceId: 5, serviceName: 'x', supplierName: 'y' })).toBe(named);
  });

  it("falls back to the service's name, spaces collapsed, and takes the supplier service's name for the address", () => {
    const named = withNameFallback(naming(arabic), {
      serviceId: 5,
      serviceName: `  ${arabic}   ${arabic} `,
      supplierName: 'Unlock  Service 7',
    });
    expect(named).toMatchObject({ title: `${arabic} ${arabic}`, slugBase: 'unlock-service-7' });
  });

  it("falls back to the supplier service's name when the service's name is blank, else gives service-<id>", () => {
    expect(
      withNameFallback(naming(arabic), { serviceId: 9, serviceName: '   ', supplierName: ' FRP  Tool ' }),
    ).toMatchObject({
      title: 'FRP Tool',
      slugBase: 'frp-tool',
    });
    expect(withNameFallback(naming(arabic), { serviceId: 9, serviceName: arabic, supplierName: arabic })).toMatchObject(
      {
        title: arabic,
        slugBase: 'service-9',
      },
    );
  });

  it('cuts the address of a 300 character name within the slug limit, on a hyphen', () => {
    const name = `${arabic} ${'word '.repeat(60)}`.trim();
    expect(name.length).toBeGreaterThan(300);
    const named = withNameFallback({ ...naming(arabic) }, { serviceId: 3, serviceName: name, supplierName: null });
    expect(named.title).toBe(name);
    expect(named.slugBase.length).toBeLessThanOrEqual(SLUG_MAX_LENGTH);
    expect(isSlug(named.slugBase)).toBe(true);
    expect(named.slugBase.endsWith('-')).toBe(false);
  });
});
