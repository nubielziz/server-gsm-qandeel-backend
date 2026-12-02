// RetailPrices: the storefront's door into the catalog (feature 15): the retail group, the shop price and the floor of services, a lock on
// a live service, and the one writer of the typed shop price (a service_group_prices row of the b2c_retail group). Decision 083: the shop
// sells at the API cost unless staff typed a price; no rule makes a shop price.
import { Injectable } from '@nestjs/common';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Money } from '../../../common/money';
import type { DbExecutor } from '../../../infra/db';
import { clientGroups, serviceGroupPrices, services } from '../db/schema';
import { shopPrice } from '../domain/service-figures';
import { RETAIL_GROUP_KIND } from './client-group-directory';
import { PriceResolver } from './price-resolver';

/** A live service as the storefront needs it once it is locked. */
export interface LockedService {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly basePrice: Money;
}

/** What the storefront knows about the price of one live service. */
export interface RetailQuote {
  readonly serviceId: number;
  readonly name: string;
  /** The B2B base price merchants pay. */
  readonly basePrice: Money;
  /** The effective cost (RESOLUTIONS catalog-1): cost, margin and floor agree on it. */
  readonly cost: Money;
  /** The lowest retail price accepted: the effective cost (decision 081), or the least amount on clearance (decision 083). */
  readonly floor: Money;
  /** The shop price staff typed (net USD before VAT), or `null` when none is typed. */
  readonly retailPrice: Money | null;
  /**
   * What the shop sells one unit at before the floor (`shopPrice`, decision 083): the typed price, else the effective cost; `null` when
   * neither (nothing typed and a cost of 0: the shop does not sell the service). The shop charges `retailNet(shopPrice, floor)`.
   */
  readonly shopPrice: Money | null;
}

/** Whether a service has a typed shop price. */
export interface RetailPriceSource {
  /** The typed shop price (net USD before VAT), or `null` when nothing is typed (the catalog row shows it, decision 060). */
  readonly price: Money | null;
  /** `manual` when a person typed the price, `null` when nothing is typed (the shop sells at the cost, decision 083). */
  readonly source: 'manual' | null;
}

/**
 * A shop price under the floor (the effective cost, decision 081) reached the writer.
 *
 * Why: decision 040: `RetailPrices.set` refuses a price under the floor itself, so no new writer can skip the invariant. The
 * callers' own `422` checks answer first; this error means a caller forgot one, so it is a server error, never a user's.
 */
export class RetailFloorError extends Error {
  /**
   * @param serviceId the service
   * @param price the refused price
   * @param floor the storefront floor of the quote
   */
  constructor(
    readonly serviceId: number,
    readonly price: Money,
    readonly floor: Money,
  ) {
    super(
      `The retail price ${price.toWire()} of service ${serviceId} is under the storefront floor ${floor.toWire()}.`,
    );
    this.name = 'RetailFloorError';
  }
}

/**
 * Reads and writes the storefront price of services.
 *
 * Why: RESOLUTIONS catalog-12 and b2c-7: the listings admin, the storefront group-price row of the catalog and the checkout must
 * all hold the retail price to the same floor, and the catalog owns `service_group_prices`, so the storefront module reaches the
 * price only through this provider. Decision 083: the shop's price of a listed service is its typed price, else its effective cost
 * (`quotes` works it out with `shopPrice`, the one function the admin listing, the shop's catalog, search pages and the checkout read).
 * It carries no connection: every method takes the caller's database handle or transaction.
 *
 * Decision 040: the retail row has two writers and no third: this provider (`set`: the listing route's price dialog, the clearance
 * switch turned off; `clear`: the price dialog's `null`, decision 083) and the group price page's replace-all, which keeps its own floor
 * check.
 *
 * Side effects: `set` and `clear` write `service_group_prices`. The caller moves the catalog price version after the commit
 * (`CatalogPriceVersion.bumpAfterCommit`).
 *
 * @see docs/contract/endpoints/storefront.md (GET and PATCH /admin/service-listings)
 * @see docs/decisions/083-automatic-shop-publish-and-cost-prices.md
 */
@Injectable()
export class RetailPrices {
  constructor(private readonly resolver: PriceResolver) {}

  /**
   * Finds the storefront's retail group.
   *
   * @param db the database or the caller's transaction
   * @returns the id of the single `b2c_retail` group, or `undefined` when it is gone
   */
  async retailGroupId(db: DbExecutor): Promise<number | undefined> {
    const [row] = await db
      .select({ id: clientGroups.id })
      .from(clientGroups)
      .where(eq(clientGroups.kind, RETAIL_GROUP_KIND))
      .limit(1);
    return row?.id;
  }

  /**
   * Finds a live service and locks its row for the rest of the transaction.
   *
   * Why: a retail price write, a listing switch and a listing create must not interleave with a service edit, a group-price
   * replace or a service delete (which decides between archiving and deleting from what refers to the service). `update`
   * is for writers of the price or status; `share` is for a writer that only adds a child row (a listing).
   *
   * @param db the caller's transaction
   * @param serviceId the service
   * @param mode `update` (default) or `share`
   * @returns the service, or `undefined` when it is unknown or archived
   */
  async lockLiveService(
    db: DbExecutor,
    serviceId: number,
    mode: 'update' | 'share' = 'update',
  ): Promise<LockedService | undefined> {
    const query = db
      .select({
        id: services.id,
        name: services.name,
        status: services.status,
        basePrice: services.basePrice,
      })
      .from(services)
      .where(and(eq(services.id, serviceId), isNull(services.archivedAt)))
      .limit(1);
    const [row] = await query.for(mode);
    return row ? { ...row, basePrice: Money.of(row.basePrice) } : undefined;
  }

  /**
   * Works out the cost, floor, typed price and shop price of several services with a fixed number of queries.
   *
   * @param db the database or the caller's transaction
   * @param serviceIds the services of a page
   * @param at the moment rule windows are judged at (default: the clock's now)
   * @returns one quote per live service; an unknown or archived service is absent from the map
   */
  async quotes(db: DbExecutor, serviceIds: readonly number[], at?: Date): Promise<Map<number, RetailQuote>> {
    const ids = [...new Set(serviceIds)];
    const quotes = new Map<number, RetailQuote>();
    if (ids.length === 0) return quotes;
    const context = await this.resolver.context(db, { serviceIds: ids, ...(at === undefined ? {} : { at }) });
    const groupId = (await this.retailGroupId(db)) ?? null;
    const prices = await this.retailPrices(db, ids, groupId);
    for (const id of ids) {
      const service = context.service(id);
      const floor = context.floor(id);
      if (!service || !floor) continue;
      const typed = prices.get(id) ?? null;
      quotes.set(id, {
        serviceId: id,
        name: service.name,
        basePrice: service.basePrice,
        cost: floor.cost,
        floor: floor.floor,
        retailPrice: typed,
        shopPrice: shopPrice(typed, floor.cost),
      });
    }
    return quotes;
  }

  /**
   * Sets the typed shop price of a service (the row of the `b2c_retail` group), replacing the old one.
   *
   * Why: decision 040: every writer of the retail row but the group price page goes through here (the listing route's price dialog,
   * the clearance switch turned off). It refuses a price under the floor of the caller's quote itself, so no writer can skip the
   * invariant (the callers' `422` checks answer first). Lock order: the caller holds the service row; this takes the price row.
   *
   * @param db the caller's transaction (the service row is locked)
   * @param serviceId the service
   * @param price the new shop price, above zero
   * @param quote the quote of the service, read by the caller in the same transaction after locking the service row
   * @returns the price it replaced, or `null` when the service had none
   * @throws {RetailFloorError} when the price is under `quote.floor`
   * @throws {RangeError} when the price is not above zero
   * @throws {Error} when the quote is of another service, or the retail group is gone (it cannot be deleted through the API)
   */
  async set(db: DbExecutor, serviceId: number, price: Money, quote: RetailQuote): Promise<Money | null> {
    if (quote.serviceId !== serviceId)
      throw new Error(`The quote of service ${quote.serviceId} cannot price ${serviceId}.`);
    if (!price.isPositive()) throw new RangeError('A retail price is above zero.');
    // Every refusal before the first write.
    if (price.cmp(quote.floor) < 0) throw new RetailFloorError(serviceId, price, quote.floor);
    const groupId = await this.retailGroupId(db);
    if (groupId === undefined) throw new Error('The storefront retail group does not exist.');
    const before = (await this.retailPrices(db, [serviceId], groupId)).get(serviceId) ?? null;
    await db
      .insert(serviceGroupPrices)
      .values({ serviceId, groupId, price: price.toWire() })
      .onConflictDoUpdate({
        target: [serviceGroupPrices.serviceId, serviceGroupPrices.groupId],
        // updated_at is bookkeeping (decision 027), so the database's now() is fine here.
        set: { price: price.toWire(), updatedAt: sql`now()` },
      });
    return before;
  }

  /**
   * Removes the typed shop price of a service (the row of the `b2c_retail` group), so the shop sells at the cost again.
   *
   * Why: decision 083 ("same price api base and let the owner set prices"): a shop price is only what staff typed, and staff can take it
   * back; the listing route's price dialog sends `retailPrice: null`. Nothing is judged: removing a price can never sell under the floor.
   * Lock order: the caller holds the service row; this takes the price row.
   *
   * @param db the caller's transaction (the service row is locked)
   * @param serviceId the service
   * @returns the price it removed, or `null` when nothing was typed (nothing is written then)
   */
  async clear(db: DbExecutor, serviceId: number): Promise<Money | null> {
    const groupId = await this.retailGroupId(db);
    if (groupId === undefined) return null;
    const [row] = await db
      .delete(serviceGroupPrices)
      .where(and(eq(serviceGroupPrices.serviceId, serviceId), eq(serviceGroupPrices.groupId, groupId)))
      .returning({ price: serviceGroupPrices.price });
    return row === undefined ? null : Money.of(row.price);
  }

  /**
   * Tells, for several services, whether a shop price is typed, and which.
   *
   * Why: plan 31 section 5.5 and decision 083: the listing rows and the catalog's service rows (decision 060) carry `retailPrice` and
   * `retailPriceSource` (`manual`, or `null` when nothing is typed and the shop sells at the cost), read with a fixed number of
   * queries for a page.
   *
   * @param db the database or the caller's transaction
   * @param serviceIds the services of a page
   * @returns one entry per service id asked
   */
  async sources(db: DbExecutor, serviceIds: readonly number[]): Promise<Map<number, RetailPriceSource>> {
    const ids = [...new Set(serviceIds)];
    const out = new Map<number, RetailPriceSource>();
    if (ids.length === 0) return out;
    const groupId = (await this.retailGroupId(db)) ?? null;
    const prices = await this.retailPrices(db, ids, groupId);
    for (const id of ids) {
      const price = prices.get(id) ?? null;
      out.set(id, { price, source: price === null ? null : 'manual' });
    }
    return out;
  }

  private async retailPrices(
    db: DbExecutor,
    serviceIds: readonly number[],
    groupId: number | null,
  ): Promise<Map<number, Money>> {
    if (groupId === null || serviceIds.length === 0) return new Map();
    const rows = await db
      .select({ serviceId: serviceGroupPrices.serviceId, price: serviceGroupPrices.price })
      .from(serviceGroupPrices)
      .where(and(eq(serviceGroupPrices.groupId, groupId), inArray(serviceGroupPrices.serviceId, [...serviceIds])));
    return new Map(rows.map((row) => [row.serviceId, Money.of(row.price)]));
  }
}
