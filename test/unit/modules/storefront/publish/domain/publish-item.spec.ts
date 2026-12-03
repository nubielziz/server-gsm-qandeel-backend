// Unit tests of the publish row rules (feature 31, plan 31 section 8.1; decisions 083 and 085): the shop price a row publishes at
// (`decidePrice`: the typed price, else the cost, never a write), the state, flags and tick (`evaluateItem`: only a ready row is ticked;
// no naming hold and no title block since decision 085), the reason a row that is not published ends with (`leftOutReason`), the closed
// lists and the failure reason.
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import { floorPrice } from '@src/modules/catalog';
import { PUBLISH_BLOCK_REASONS } from '@src/modules/storefront/db/schema';
import { NAMING_FLAGS } from '@src/modules/storefront/publish/domain/naming';
import {
  MAX_RESULT_DETAIL_LENGTH,
  PUBLISH_FLAGS,
  PUBLISH_RESULT_REASONS,
  REMOVED_HOLD_REASONS,
  REVIEW_FLAGS,
  type PriceNow,
  type PriceShown,
  type PublishFacts,
  decidePrice,
  evaluateItem,
  failureReason,
  itemState,
  leftOutReason,
  resultDetail,
} from '@src/modules/storefront/publish/domain/publish-item';

const m = (value: string) => Money.of(value);

/**
 * The service now: cost and floor, and the typed shop price. The floor is the cost (decision 081, 0.0001 for a cost of 0) unless a test
 * gives one: the decider and the evaluator honour any floor they are given.
 */
function now(options: { cost: string; floor?: string; stored?: string | null }): PriceNow {
  return {
    cost: m(options.cost),
    floor: options.floor === undefined ? floorPrice(m(options.cost), false) : m(options.floor),
    typed: options.stored == null ? null : m(options.stored),
  };
}

/** A row prepared at cost 10.0000 with no typed price. */
function row(overrides: Partial<PriceShown> = {}): PriceShown {
  return { cost: m('10'), existingPrice: null, ...overrides };
}

describe('decidePrice (decision 083: the typed shop price, else the cost; nothing is written)', () => {
  it('keeps a typed shop price, wherever the cost went', () => {
    for (const cost of ['10', '25', '0']) {
      expect(decidePrice(row({ existingPrice: m('20') }), now({ cost, stored: '20' }))).toEqual({
        kind: 'keep',
        price: m('20'),
        why: 'typed',
        detail: null,
      });
    }
  });

  it('keeps a typed price under the cost as typed (the shop charges the floor over it, or the price on clearance)', () => {
    expect(decidePrice(row({ existingPrice: m('8') }), now({ cost: '10', stored: '8' }))).toMatchObject({
      kind: 'keep',
      price: m('8'),
      why: 'typed',
    });
  });

  it('sells at the cost when nothing is typed: the cost of now, never a rule price', () => {
    expect(decidePrice(row(), now({ cost: '10' }))).toEqual({
      kind: 'keep',
      price: m('10'),
      why: 'cost',
      detail: null,
    });
    expect(decidePrice(row(), now({ cost: '0.0001' }))).toMatchObject({
      price: m('0.0001'),
      why: 'cost',
    });
  });

  it('says so when the price differs from the figure of the preview: a moved cost, or a price typed or removed since', () => {
    expect(decidePrice(row(), now({ cost: '12.5' }))).toEqual({
      kind: 'keep',
      price: m('12.5'),
      why: 'cost',
      detail: 'The price is $12.50, not the $10.00 of the preview.',
    });
    expect(decidePrice(row(), now({ cost: '10', stored: '25.99' })).detail).toBe(
      'The price is $25.99, not the $10.00 of the preview.',
    );
    expect(decidePrice(row({ existingPrice: m('25.99') }), now({ cost: '10' })).detail).toBe(
      'The price is $10.00, not the $25.99 of the preview.',
    );
  });

  it('refuses price_missing (no_cost) only for a service with nothing typed and a cost of 0', () => {
    expect(decidePrice(row({ cost: m('0') }), now({ cost: '0' }))).toEqual({
      kind: 'refuse',
      reason: 'price_missing',
      missing: 'no_cost',
      detail: null,
    });
    // A cost of 0 with a typed price is a price.
    expect(decidePrice(row({ cost: m('0') }), now({ cost: '0', stored: '4' })).kind).toBe('keep');
  });

  it('never decides a write, a below_floor or a cost_moved refusal any more', () => {
    for (const cost of ['0', '0.0001', '5', '10', '100']) {
      for (const stored of [null, '1', '20']) {
        const decision = decidePrice(row(), now({ cost, stored }));
        expect(['keep', 'refuse']).toContain(decision.kind);
        if (decision.kind === 'refuse') expect(decision.reason).toBe('price_missing');
      }
    }
  });
});

/** Facts of a publishable service: active, open category, IMEI, automatic with a usable supplier, not listed. */
function facts(overrides: Partial<PublishFacts> = {}): PublishFacts {
  return {
    listed: false,
    serviceStatus: 'active',
    serviceType: 'imei',
    fulfillment: 'auto',
    categoryActive: true,
    categoryName: 'Carrier unlock',
    categoryAllowedGroupIds: [],
    retailGroupId: 4,
    supply: 'ok',
    ...overrides,
  };
}

const atCost = decidePrice(row(), now({ cost: '10' }));

describe('evaluateItem', () => {
  it('judges every blocking reason in its order, the first that applies winning', () => {
    const cases: Array<[Partial<PublishFacts>, Parameters<typeof evaluateItem>[0]['price'], string]> = [
      [{ listed: true, serviceStatus: 'disabled' }, undefined, 'already_listed'],
      [{ serviceStatus: 'disabled', categoryActive: false }, undefined, 'service_disabled'],
      [{ categoryActive: false, categoryAllowedGroupIds: [1] }, undefined, 'category_inactive'],
      [{ categoryAllowedGroupIds: [1], serviceType: 'file' }, undefined, 'b2b_only'],
      [{ serviceType: 'file', supply: 'no_link' }, undefined, 'not_orderable'],
      [{ supply: 'supplier_unavailable' }, undefined, 'supplier_unavailable'],
      [{ supply: 'no_link' }, undefined, 'supplier_unavailable'],
      [{ supply: 'out_of_stock' }, undefined, 'out_of_stock'],
      [{}, { kind: 'refuse', reason: 'price_missing', missing: 'no_cost', detail: null }, 'price_missing'],
    ];
    for (const [overrides, price, reason] of cases) {
      const result = evaluateItem({
        facts: facts(overrides),
        flags: [],
        ...(price === undefined ? {} : { price }),
      });
      expect(result.blockedReason, reason).toBe(reason as never);
      expect(result.state).toBe('blocked');
      expect(result.included).toBe(false);
    }
  });

  it('blocks an automatic stock service with no supplier and no code out_of_stock, and lets one with a code through (decision 069)', () => {
    // `supplyStates` reads a stock service with an available code as `ok`, so the row is judged on the price only.
    expect(evaluateItem({ facts: facts({ supply: 'ok' }), flags: [] }).blockedReason).toBeNull();
    const empty = evaluateItem({ facts: facts({ supply: 'out_of_stock' }), flags: [] });
    expect(empty).toMatchObject({ state: 'blocked', blockedReason: 'out_of_stock', included: false });
    // A manual stock service waits for staff when its stock runs out: never blocked for it.
    expect(
      evaluateItem({ facts: facts({ fulfillment: 'manual', supply: 'out_of_stock' }), flags: [] }).blockedReason,
    ).toBeNull();
    // The facts come first: a disabled service stays service_disabled.
    expect(
      evaluateItem({ facts: facts({ serviceStatus: 'disabled', supply: 'out_of_stock' }), flags: [] }).blockedReason,
    ).toBe('service_disabled');
  });

  it('lists out_of_stock right after supplier_unavailable among the blocking reasons', () => {
    const reasons: readonly string[] = PUBLISH_BLOCK_REASONS;
    expect(reasons.indexOf('out_of_stock')).toBe(reasons.indexOf('supplier_unavailable') + 1);
  });

  it('lets a manual service without a supplier through, and a B2B category that names the retail group', () => {
    expect(evaluateItem({ facts: facts({ fulfillment: 'manual', supply: 'no_link' }), flags: [] }).blockedReason).toBe(
      null,
    );
    expect(evaluateItem({ facts: facts({ categoryAllowedGroupIds: [1, 4] }), flags: [] }).blockedReason).toBe(null);
    expect(
      evaluateItem({ facts: facts({ retailGroupId: null, categoryAllowedGroupIds: [1] }), flags: [] }).blockedReason,
    ).toBe('b2b_only');
  });

  it('publishes a row with each removed hold: ready, ticked, the flag kept as information (decision 085)', () => {
    for (const flag of ['title_long', 'duplicate_name', 'title_taken', 'quantity_text', 'multi_country']) {
      expect(evaluateItem({ facts: facts(), flags: [flag], price: atCost }), flag).toEqual({
        state: 'ready',
        blockedReason: null,
        flags: [flag as never],
        included: true,
      });
    }
    // All five at once, too.
    expect(evaluateItem({ facts: facts(), flags: [...REVIEW_FLAGS], price: atCost }).included).toBe(true);
  });

  it('keeps every other naming flag ready', () => {
    for (const flag of [
      'title_81_100',
      'title_lacks_brand',
      'brackets_repaired',
      'marketing_kept',
      'slug_suffixed',
      'no_brand',
      'country_from_group',
      'carrier_no_country',
    ]) {
      expect(evaluateItem({ facts: facts(), flags: [flag], price: atCost }).state, flag).toBe('ready');
    }
  });

  it('sets the price flags from the decision and drops stale ones, and leaves them alone without a decision', () => {
    // The flags of the retired rules go: a row at the cost has no price flag.
    expect(
      evaluateItem({ facts: facts(), flags: ['no_brand', 'no_rule', 'price_at_floor'], price: atCost }).flags,
    ).toEqual(['no_brand']);
    const kept = decidePrice(row(), now({ cost: '10', stored: '20' }));
    expect(evaluateItem({ facts: facts(), flags: ['price_at_floor'], price: kept })).toMatchObject({
      state: 'ready',
      flags: ['price_kept'],
    });
    const noCost = decidePrice(row({ cost: m('0') }), now({ cost: '0' }));
    expect(evaluateItem({ facts: facts(), flags: [], price: noCost })).toMatchObject({
      blockedReason: 'price_missing',
      flags: ['no_cost'],
    });
    expect(evaluateItem({ facts: facts(), flags: ['price_kept', 'bogus'] }).flags).toEqual(['price_kept']);
  });

  it('ticks only a ready row: nothing is fixed automatically (decision 083)', () => {
    const missing = { kind: 'refuse', reason: 'price_missing', missing: 'no_cost', detail: null } as const;
    const ready = { facts: facts(), flags: [] as string[], price: atCost };
    expect(evaluateItem(ready).included).toBe(true);
    expect(evaluateItem({ ...ready, flags: ['title_long'] }).included).toBe(true);
    expect(evaluateItem({ ...ready, price: missing }).included).toBe(false);
    expect(evaluateItem({ ...ready, facts: facts({ supply: 'no_link' }) }).included).toBe(false);
  });

  it('itemState follows the blocking reason alone: no new row is in review (decision 085)', () => {
    expect(itemState('slug_taken')).toBe('blocked');
    expect(itemState(null)).toBe('ready');
  });
});

describe('the closed lists', () => {
  it('PUBLISH_FLAGS holds every naming flag and the four price flags, once each', () => {
    expect(new Set(PUBLISH_FLAGS).size).toBe(PUBLISH_FLAGS.length);
    for (const flag of NAMING_FLAGS) expect(PUBLISH_FLAGS as readonly string[]).toContain(flag);
    expect(PUBLISH_FLAGS.filter((flag) => !(NAMING_FLAGS as readonly string[]).includes(flag))).toEqual([
      'price_at_floor',
      'price_kept',
      'no_rule',
      'no_cost',
    ]);
  });

  it('PUBLISH_RESULT_REASONS holds left_out, every blocking reason, every flag that needs a person, service_gone, cost_moved, over_limit and failed, once each', () => {
    expect(new Set(PUBLISH_RESULT_REASONS).size).toBe(PUBLISH_RESULT_REASONS.length);
    for (const reason of PUBLISH_BLOCK_REASONS) expect(PUBLISH_RESULT_REASONS as readonly string[]).toContain(reason);
    for (const reason of REVIEW_FLAGS) expect(PUBLISH_RESULT_REASONS as readonly string[]).toContain(reason);
    for (const reason of ['left_out', 'service_gone', 'cost_moved', 'over_limit', 'failed']) {
      expect(PUBLISH_RESULT_REASONS as readonly string[]).toContain(reason);
    }
  });

  it('REVIEW_FLAGS are the five holds decision 085 removed, the first naming flags, in the order of PUBLISH_FLAGS', () => {
    expect([...REVIEW_FLAGS] as string[]).toEqual([
      'title_long',
      'duplicate_name',
      'title_taken',
      'quantity_text',
      'multi_country',
    ]);
    expect([...REVIEW_FLAGS] as string[]).toEqual(NAMING_FLAGS.slice(0, 5) as string[]);
    expect(PUBLISH_FLAGS.slice(0, 5) as string[]).toEqual([...REVIEW_FLAGS]);
  });

  it('REMOVED_HOLD_REASONS are the five holds and the two title blocks, each a result reason (old rows keep them)', () => {
    expect([...REMOVED_HOLD_REASONS] as string[]).toEqual([...REVIEW_FLAGS, 'title_missing', 'title_too_long']);
    for (const reason of REMOVED_HOLD_REASONS) expect(PUBLISH_RESULT_REASONS as readonly string[]).toContain(reason);
  });
});

describe('leftOutReason (decision 083: every row that is not published ends with a reason)', () => {
  it('names the blocking reason first', () => {
    expect(leftOutReason({ blockedReason: 'supplier_unavailable', flags: ['title_long'] })).toBe(
      'supplier_unavailable',
    );
    expect(leftOutReason({ blockedReason: 'b2b_only', flags: [] })).toBe('b2b_only');
  });

  it('else, on a row of a run prepared before decision 085, the first flag that held it, in the order of PUBLISH_FLAGS', () => {
    expect(leftOutReason({ blockedReason: null, flags: ['no_brand', 'multi_country', 'duplicate_name'] })).toBe(
      'duplicate_name',
    );
    expect(leftOutReason({ blockedReason: null, flags: ['quantity_text'] })).toBe('quantity_text');
  });

  it('else left_out (a soft flag never holds a row back)', () => {
    expect(leftOutReason({ blockedReason: null, flags: ['no_brand', 'slug_suffixed'] })).toBe('left_out');
    expect(leftOutReason({ blockedReason: null, flags: [] })).toBe('left_out');
  });
});

describe('failureReason and resultDetail', () => {
  it('names the violated constraint, else says unexpected error', () => {
    const pg = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'service_listings_slug_uq' });
    expect(failureReason(new Error('wrapped', { cause: pg }))).toBe('service_listings_slug_uq');
    expect(failureReason(new Error('boom'))).toBe('unexpected error');
    expect(failureReason('not an error')).toBe('unexpected error');
  });

  it('joins the sentences and cuts them to 300 characters', () => {
    expect(resultDetail([null, 'One.', '', undefined, 'Two.'])).toBe('One. Two.');
    expect(resultDetail([null])).toBe(null);
    expect(resultDetail(['x'.repeat(400)])).toHaveLength(MAX_RESULT_DETAIL_LENGTH);
  });
});
