// Sorting the public service list by price (feature 22): the price is worked out in code, so the SQL order is completed here. The
// same rows are put in group order when the search engine answered (decision 090). Pure functions; the integration test of the
// catalog walks both directions with stable paging.
import type { ListSort } from '../../../common/contract';
import type { Money } from '../../../common/money';
import type { ServiceListing } from '../db/schema';

/** A listing with the price the visitor sees for one unit (`gross` in the chosen currency). */
export interface PricedListing {
  readonly listing: ServiceListing;
  readonly gross: Money;
}

/** The value a non-price sort field orders a listing by (the SQL column behind it); used to find rows the SQL order ties. */
function sortValue(listing: ServiceListing, field: string): string | number | boolean | null {
  switch (field) {
    case 'featured':
      return listing.isFeatured;
    case 'sort':
      return listing.sort;
    case 'title':
      return listing.publicTitle;
    case 'popular':
      return listing.sales30d;
    case 'listedAt':
      return listing.listedAt?.getTime() ?? null;
    case 'group':
      // The group order is a total order: every service has its own place, so no two rows tie on it.
      return listing.serviceId;
    default:
      return null;
  }
}

/**
 * Re-orders the runs of rows that tie on the sort keys before a key that is applied in code.
 *
 * Why: the price and the group order are not engine or SQL sorts, so each takes its place in the sort here: rows that tie on every key
 * before it (the rows arrive ordered by the other keys) form a run, and each run is sorted by `compare`. The sort is stable, so rows
 * `compare` calls equal keep their arrival order.
 *
 * @param items the rows in arrival order
 * @param before the sort fields before the key applied here
 * @param compare how two rows of a run order
 * @returns the rows, each run re-ordered
 */
function reorderRuns<T extends { readonly listing: ServiceListing }>(
  items: readonly T[],
  before: readonly string[],
  compare: (a: T, b: T) => number,
): T[] {
  const runOf = (item: T) => JSON.stringify(before.map((field) => sortValue(item.listing, field)));
  const out: T[] = [];
  let run: T[] = [];
  let runKey: string | undefined;
  const flush = () => {
    run.sort(compare);
    for (const item of run) out.push(item);
    run = [];
  };
  for (const item of items) {
    const key = runOf(item);
    if (runKey !== undefined && key !== runKey) flush();
    runKey = key;
    run.push(item);
  }
  flush();
  return out;
}

/**
 * Orders listings that SQL already ordered by every sort key except `price`, so that the price takes its place in the sort.
 *
 * Why: `_sort=price` (and `_sort=featured,price`) cannot be an `ORDER BY` because the price is `max(retail row, floor)` plus tax and
 * the exchange rate. The rows arrive ordered by the keys without `price` (the id last). Rows that tie on every key before `price` are
 * re-ordered by price in the requested direction; the sort is stable, so equal prices keep the SQL order, and the keys after `price`
 * only break ties, which the SQL order already did. A sort without `price` returns the rows unchanged. A `group` key before `price`
 * leaves no tie to re-order (every service has its own place in the group order).
 *
 * @param items the priced listings in SQL order
 * @param sort the requested sort keys, `price` among them
 * @returns the listings in the final order
 */
export function applyPriceSort(items: readonly PricedListing[], sort: readonly ListSort[]): ServiceListing[] {
  const at = sort.findIndex((key) => key.field === 'price');
  if (at === -1) return items.map((item) => item.listing);
  const order = sort[at]!.order === 'desc' ? -1 : 1;
  const before = sort.slice(0, at).map((key) => key.field);
  return reorderRuns(items, before, (a, b) => a.gross.cmp(b.gross) * order).map((item) => item.listing);
}

/**
 * Puts rows in group order where the search engine answered, which knows no group order.
 *
 * Why: decision 090: `_sort=group` with `q` cannot be an engine sort (a group's position is not in the index), so the matches are
 * read like a price sort reads them and ordered here. The rows arrive in the engine's order for every other key; rows that tie on
 * every key before `group` are re-ordered by the place of their service in the catalog's group order, in the requested direction. A place
 * is unique, so keys after `group` only break ties that cannot happen and have no effect. A service without a place (it vanished after
 * the places were read) goes last in both directions. A sort without `group` returns the rows unchanged.
 *
 * @param items the rows in the engine's order
 * @param sort the requested sort keys, `group` among them
 * @param places the place (0 first) of each service id in the catalog's group order
 * @returns the rows in the final order
 */
export function applyGroupSort<T extends { readonly listing: ServiceListing }>(
  items: readonly T[],
  sort: readonly ListSort[],
  places: ReadonlyMap<number, number>,
): T[] {
  const at = sort.findIndex((key) => key.field === 'group');
  if (at === -1) return [...items];
  const order = sort[at]!.order === 'desc' ? -1 : 1;
  const before = sort.slice(0, at).map((key) => key.field);
  return reorderRuns(items, before, (a, b) => {
    const first = places.get(a.listing.serviceId);
    const second = places.get(b.listing.serviceId);
    if (first === second) return 0;
    if (first === undefined) return 1;
    if (second === undefined) return -1;
    return (first - second) * order;
  });
}
