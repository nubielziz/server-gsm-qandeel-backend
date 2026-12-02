// Unit tests of the group price set check: unknown and repeated groups, and every row (the retail row included) against the
// floor of the service (the effective cost, decision 081; the least amount on clearance, decision 083), reported together with their
// dotted paths.
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import { groupPriceProblems, keepStoredRetailRow, retailRowUntouched } from '@src/modules/catalog/domain/group-prices';
import { floorPrice } from '@src/modules/catalog/domain/service-figures';

const m = (text: string) => Money.of(text);

/** Two merchant groups and the storefront's retail group (9): the check treats them alike. */
const GROUPS = new Set([1, 2, 9]);
/** The effective cost of the demo's AT&T unlock and its floor (the cost), as `PricingContext.floor` gives them. */
const COST = { cost: m('13.5'), floor: floorPrice(m('13.5'), false) };
/** The same service on clearance (decision 083): the floor is the least amount. */
const CLEARANCE = { cost: m('13.5'), floor: floorPrice(m('13.5'), true) };
const check = (rows: Array<[number, string]>, quote = COST) =>
  groupPriceProblems(
    rows.map(([groupId, price]) => ({ groupId, price: m(price) })),
    GROUPS,
    quote,
  );

describe('groupPriceProblems', () => {
  it('accepts a set at or above the cost: the cost itself is enough, for a merchant group and for the retail row', () => {
    expect(
      check([
        [1, '13.50'],
        [2, '13.51'],
        [9, '13.50'],
      ]),
    ).toEqual([]);
    // Above the cost by any margin is fine, the retail row too: there is no 1.10 x base price rule any more.
    expect(
      check([
        [1, '14.31'],
        [2, '15'],
        [9, '17.28'],
      ]),
    ).toEqual([]);
    expect(check([])).toEqual([]);
  });

  it('refuses a row one cent under the cost, with the same words for a merchant group and for the retail row', () => {
    const message = 'Below the cost of $13.50. Enter the cost or more.';
    expect(
      check([
        [1, '13.49'],
        [2, '13.4999'],
        [9, '13.49'],
      ]),
    ).toEqual([
      { field: 'prices.0.price', message },
      { field: 'prices.1.price', message },
      { field: 'prices.2.price', message },
    ]);
  });

  it('names the later occurrence of a repeated group, and an unknown group', () => {
    expect(
      check([
        [1, '15'],
        [2, '15'],
        [1, '16'],
        [404, '5'],
      ]),
    ).toEqual([
      { field: 'prices.2.groupId', message: 'Listed twice' },
      { field: 'prices.3.groupId', message: 'This group does not exist.' },
    ]);
  });

  it('reports every problem together', () => {
    const problems = check([
      [1, '1'],
      [1, '1'],
      [9, '1'],
      [77, '1'],
    ]);
    expect(problems.map((problem) => problem.field)).toEqual([
      'prices.0.price',
      'prices.1.groupId',
      'prices.1.price',
      'prices.2.price',
      'prices.3.groupId',
    ]);
  });

  it('holds a service that costs nothing to 0.0001, the least price above zero', () => {
    const free = (price: string) =>
      groupPriceProblems([{ groupId: 1, price: m(price) }], GROUPS, { cost: m('0'), floor: floorPrice(m('0'), false) });
    expect(free('0.0001')).toEqual([]);
    expect(free('0')).toEqual([
      { field: 'prices.0.price', message: 'Below the cost of $0.00. Enter the cost or more.' },
    ]);
  });
});

describe('groupPriceProblems on clearance (decision 083)', () => {
  it('accepts every row under the cost, the retail row included, while the service may be sold below the cost', () => {
    expect(
      check(
        [
          [1, '1.00'],
          [2, '0.0001'],
          [9, '9.99'],
        ],
        CLEARANCE,
      ),
    ).toEqual([]);
  });

  it('still names a repeated or unknown group', () => {
    expect(
      check(
        [
          [1, '1'],
          [1, '1'],
          [77, '1'],
        ],
        CLEARANCE,
      ).map((problem) => problem.field),
    ).toEqual(['prices.1.groupId', 'prices.2.groupId']);
  });
});

describe('groupPriceProblems with a kept group', () => {
  it('does not hold the row of the group whose stored price stays to the cost', () => {
    const rows = [
      { groupId: 9, price: m('1.00') },
      { groupId: 1, price: m('1.00') },
    ];
    expect(groupPriceProblems(rows, GROUPS, COST, 9)).toEqual([
      { field: 'prices.1.price', message: expect.stringContaining('Below the cost') },
    ]);
  });

  it('still refuses that group listed twice', () => {
    const rows = [
      { groupId: 9, price: m('30.00') },
      { groupId: 9, price: m('30.00') },
    ];
    expect(groupPriceProblems(rows, GROUPS, COST, 9)).toEqual([{ field: 'prices.1.groupId', message: 'Listed twice' }]);
  });
});

describe('retailRowUntouched', () => {
  const rows = (price?: string) => [
    { groupId: 1, price: m('20.00') },
    ...(price === undefined ? [] : [{ groupId: 9, price: m(price) }]),
  ];

  it('is true when the retail row is the figure the form loaded, however it is written', () => {
    expect(retailRowUntouched(rows('13.99'), 9, m('13.9900'))).toBe(true);
  });

  it('is true when the form loaded no retail price and sends no retail row', () => {
    expect(retailRowUntouched(rows(), 9, null)).toBe(true);
  });

  it('is false when staff typed another figure, removed the row, or added one', () => {
    expect(retailRowUntouched(rows('14.99'), 9, m('13.99'))).toBe(false);
    expect(retailRowUntouched(rows(), 9, m('13.99'))).toBe(false);
    expect(retailRowUntouched(rows('13.99'), 9, null)).toBe(false);
  });
});

describe('keepStoredRetailRow', () => {
  const sent = [
    { groupId: 1, price: '20.0000' },
    { groupId: 9, price: '13.9900' },
    { groupId: 2, price: '21.0000' },
  ];

  it('puts the stored retail row in place of the one sent', () => {
    expect(keepStoredRetailRow(sent, 9, { groupId: 9, price: '14.9900' })).toEqual([
      { groupId: 1, price: '20.0000' },
      { groupId: 2, price: '21.0000' },
      { groupId: 9, price: '14.9900' },
    ]);
  });

  it('adds it when the form sent none, and leaves none when nothing is stored', () => {
    expect(keepStoredRetailRow([sent[0]!], 9, { groupId: 9, price: '14.9900' })).toEqual([
      { groupId: 1, price: '20.0000' },
      { groupId: 9, price: '14.9900' },
    ]);
    expect(keepStoredRetailRow(sent, 9, undefined)).toEqual([
      { groupId: 1, price: '20.0000' },
      { groupId: 2, price: '21.0000' },
    ]);
  });
});

describe('a row with price null (decision 083: no fixed price; for the retail group, the typed shop price is removed)', () => {
  it('has no figure to judge, but its group is still checked', () => {
    expect(groupPriceProblems([{ groupId: 9, price: null }], GROUPS, COST)).toEqual([]);
    expect(
      groupPriceProblems(
        [
          { groupId: 404, price: null },
          { groupId: 1, price: m('15') },
          { groupId: 1, price: null },
        ],
        GROUPS,
        COST,
      ),
    ).toEqual([
      { field: 'prices.0.groupId', message: 'This group does not exist.' },
      { field: 'prices.2.groupId', message: 'Listed twice' },
    ]);
  });

  it('is never an untouched retail row: an explicit null removes the stored price, whatever the form loaded', () => {
    const rows = [{ groupId: 9, price: null }];
    expect(retailRowUntouched(rows, 9, null)).toBe(false);
    expect(retailRowUntouched(rows, 9, m('25.99'))).toBe(false);
    // A null row of another group changes nothing of the retail row.
    expect(retailRowUntouched([{ groupId: 1, price: null }], 9, null)).toBe(true);
  });
});
