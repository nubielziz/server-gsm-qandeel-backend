// Tests of the price sort of the public service list: ascending, descending, ties keep the SQL order, earlier keys group the rows; and
// of the group order the search engine's matches are put in (decision 090).
import { describe, expect, it } from 'bun:test';
import { Money } from '@src/common/money';
import type { ServiceListing } from '@src/modules/storefront/db/schema';
import { type PricedListing, applyGroupSort, applyPriceSort } from '@src/modules/storefront/domain/price-sort';

const listing = (id: number, overrides: Partial<ServiceListing> = {}) =>
  ({
    id,
    serviceId: id,
    isFeatured: false,
    sort: 0,
    publicTitle: `t${id}`,
    sales30d: 0,
    listedAt: null,
    ...overrides,
  }) as ServiceListing;
const item = (id: number, gross: string, overrides: Partial<ServiceListing> = {}): PricedListing => ({
  listing: listing(id, overrides),
  gross: Money.of(gross),
});
const ids = (rows: ServiceListing[]) => rows.map((row) => row.id);

describe('applyPriceSort', () => {
  const rows = [item(1, '5.0000'), item(2, '3.0000'), item(3, '5.0000'), item(4, '1.0000')];

  it('returns the SQL order when price is not a sort key', () => {
    expect(ids(applyPriceSort(rows, [{ field: 'title', order: 'asc' }]))).toEqual([1, 2, 3, 4]);
  });

  it('sorts ascending and keeps the SQL order among equal prices', () => {
    expect(ids(applyPriceSort(rows, [{ field: 'price', order: 'asc' }]))).toEqual([4, 2, 1, 3]);
  });

  it('sorts descending and keeps the SQL order among equal prices', () => {
    expect(ids(applyPriceSort(rows, [{ field: 'price', order: 'desc' }]))).toEqual([1, 3, 2, 4]);
  });

  it('sorts by price only inside rows that tie on the keys before it', () => {
    const featured = [
      item(1, '9.0000', { isFeatured: true }),
      item(2, '2.0000', { isFeatured: true }),
      item(3, '1.0000'),
    ];
    expect(
      ids(
        applyPriceSort(featured, [
          { field: 'featured', order: 'desc' },
          { field: 'price', order: 'asc' },
        ]),
      ),
    ).toEqual([2, 1, 3]);
  });

  it('compares prices as exact decimals', () => {
    const exact = [item(1, '10.0000'), item(2, '9.9999')];
    expect(ids(applyPriceSort(exact, [{ field: 'price', order: 'asc' }]))).toEqual([2, 1]);
  });

  it('leaves the rows alone when group comes before price: a place is unique, so no two rows tie on it', () => {
    expect(
      ids(
        applyPriceSort(rows, [
          { field: 'group', order: 'asc' },
          { field: 'price', order: 'asc' },
        ]),
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  it('sorts by price first when price comes before group; equal prices keep the group order the rows arrive in', () => {
    expect(
      ids(
        applyPriceSort(rows, [
          { field: 'price', order: 'asc' },
          { field: 'group', order: 'asc' },
        ]),
      ),
    ).toEqual([4, 2, 1, 3]);
  });
});

describe('applyGroupSort', () => {
  // The engine's order is 1, 2, 3, 4. The groups put service 3 first, then 1, then 4, then 2.
  const places = new Map([
    [3, 0],
    [1, 1],
    [4, 2],
    [2, 3],
  ]);
  const rows = [item(1, '5.0000'), item(2, '3.0000'), item(3, '5.0000'), item(4, '1.0000')];
  const idsOf = (items: PricedListing[]) => items.map((row) => row.listing.id);

  it('returns the rows in their order when group is not a sort key', () => {
    expect(idsOf(applyGroupSort(rows, [{ field: 'price', order: 'asc' }], places))).toEqual([1, 2, 3, 4]);
    expect(idsOf(applyGroupSort(rows, [], places))).toEqual([1, 2, 3, 4]);
  });

  it('puts the rows in the order of their places, ascending', () => {
    expect(idsOf(applyGroupSort(rows, [{ field: 'group', order: 'asc' }], places))).toEqual([3, 1, 4, 2]);
  });

  it('reverses the whole sequence when descending', () => {
    expect(idsOf(applyGroupSort(rows, [{ field: 'group', order: 'desc' }], places))).toEqual([2, 4, 1, 3]);
  });

  it('re-orders only the rows that tie on the keys before group', () => {
    // The engine put the featured services first: 1 and 2, then 3 and 4. Each run takes its own group order, so the featured ones stay
    // ahead although service 3 has the first place of all.
    const featured = [
      item(1, '1.0000', { isFeatured: true }),
      item(2, '1.0000', { isFeatured: true }),
      item(3, '1.0000'),
      item(4, '1.0000'),
    ];
    expect(
      idsOf(
        applyGroupSort(
          featured,
          [
            { field: 'featured', order: 'desc' },
            { field: 'group', order: 'asc' },
          ],
          places,
        ),
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  it('ignores the keys after group, since a place is unique', () => {
    expect(
      idsOf(
        applyGroupSort(
          rows,
          [
            { field: 'group', order: 'asc' },
            { field: 'title', order: 'desc' },
          ],
          places,
        ),
      ),
    ).toEqual([3, 1, 4, 2]);
  });

  it('puts a service without a place last in both directions', () => {
    const partial = new Map([
      [2, 0],
      [4, 1],
    ]);
    expect(idsOf(applyGroupSort(rows, [{ field: 'group', order: 'asc' }], partial))).toEqual([2, 4, 1, 3]);
    expect(idsOf(applyGroupSort(rows, [{ field: 'group', order: 'desc' }], partial))).toEqual([4, 2, 1, 3]);
  });

  it('returns a new list and no rows for no rows', () => {
    expect(applyGroupSort([], [{ field: 'group', order: 'asc' }], places)).toEqual([]);
    const same = applyGroupSort(rows, [], places);
    expect(same).not.toBe(rows);
  });
});
