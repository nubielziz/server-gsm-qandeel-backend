// StorefrontServices: the read-only view of the catalog the storefront and the customers module use (feature 14a).
// The storefront module prices and lists; this file only says which services a group may buy.
import { Injectable } from '@nestjs/common';
import { Money } from '../../../common/money';
import type { DbExecutor } from '../../../infra/db';
import type { ServiceFieldType, ServiceType } from '../db/schema';
import { listingTitlesOf } from '../infra/foreign-reads.repository';
import {
  type SellableFilter,
  countServicesByCategory,
  findInStockIds,
  findOptionLabels,
  findPricedAmong,
  findPricedServiceIds,
  findPricedServicePage,
  findServiceIdsInGroupOrder,
  findServiceIdsOfCategory,
  findSellableServices,
  findServiceNames,
  findServiceFields,
} from '../infra/storefront-services.repository';
// The two reads of the console's home sections (decision 089), apart from the list above so the two changes merge cleanly.
import { findCategoryNames, findServiceBriefs } from '../infra/storefront-services.repository';

/** A service as the storefront needs it: no cost, no supplier, no staff-only flag. */
export interface SellableService {
  readonly id: number;
  readonly name: string;
  readonly type: ServiceType;
  readonly categoryId: number;
  readonly categoryName: string;
  /** The service's own text, shown on its page. */
  readonly info: string;
  /** The delivery time as text (`'1 day'`). */
  readonly deliveryTime: string;
  readonly slaMinutes: number;
  /** The base price of the service (the storefront floor is the effective cost, not a share of this, decision 081). */
  readonly basePrice: Money;
  readonly minQty: number;
  readonly maxQty: number;
  readonly qtyOptions: readonly number[];
}

/** A category of the storefront with the number of public services in it. */
export interface SellableCategory {
  readonly id: number;
  readonly name: string;
  readonly type: ServiceType;
  readonly sort: number;
  readonly serviceCount: number;
}

export type { SellableFilter };

/** A service as a buyer's own record names it: no price, no visibility rule. */
export interface ServiceName {
  readonly id: number;
  /** The title the service is published under, or its catalog name when it has no listing. */
  readonly name: string;
  readonly type: ServiceType;
  readonly deliveryTime: string;
}

/** A service as the console's home sections name a pick: the catalog's own name, whatever the service's state. */
export interface ServiceBrief {
  readonly id: number;
  /** The service's name in the catalog (not the listing's public title). */
  readonly name: string;
  readonly type: ServiceType;
  /** `null` only on an archived service whose group was deleted. */
  readonly categoryId: number | null;
  /** The name of its group, `''` when it has none. */
  readonly categoryName: string;
  /** The service was archived (deleted while orders used it): it cannot be picked any more. */
  readonly archived: boolean;
}

/** An order field of a service as the storefront shows it. */
export interface SellableField {
  readonly id: number;
  readonly key: string;
  readonly label: string;
  readonly fieldType: ServiceFieldType;
  readonly options: readonly string[];
  readonly required: boolean;
  /** A regular expression the value must match; `''` for none. */
  readonly regex: string;
  /** The form order (with `id` as the tie-break); the checkout picks the main input by it. */
  readonly sort: number;
  /** The field is the service's main input: its value travels as the IMEI parameter (decision 065). */
  readonly isMainInput: boolean;
}

/**
 * Says which services a merchant group may buy and what their order forms ask.
 *
 * Why: catalog-3 and the storefront rules: archived or disabled services, services in an inactive category and services whose
 * category excludes the storefront's retail group are never listed or sold. The storefront passes the retail group id and gets
 * only what it may show; the rule is the merchant catalog's (`visibleTo`), so the portal and the shop never disagree.
 *
 * Side effects: none (reads only).
 */
@Injectable()
export class StorefrontServices {
  /**
   * Lists the ids of the services the storefront may sell and shows: visible to the group, with a shop price (typed, else a cost above
   * zero, decision 083) and a listing that is switched on, at most 10 000 of them.
   *
   * @param db the database or a transaction
   * @param groupId the storefront's retail group
   * @param filter optional narrowing by service type, category and stock (feature 22); none restricts nothing
   * @returns the ids in ascending order
   */
  priced(db: DbExecutor, groupId: number, filter?: SellableFilter): Promise<number[]> {
    return findPricedServiceIds(db, groupId, filter);
  }

  /**
   * Lists one page of the ids the storefront may sell (visible to the group and with a shop price), after an id, with no ceiling.
   *
   * Why: feature 29, plan section 4.5: the search reconcile and the rebuild walk every searchable service; `priced` stops at 10 000.
   *
   * @param db the database or a transaction
   * @param groupId the storefront's retail group
   * @param afterId the last id of the previous page (0 for the first)
   * @param limit the page size
   * @returns the ids, ascending; fewer than `limit` on the last page
   */
  pricedPage(db: DbExecutor, groupId: number, afterId: number, limit: number): Promise<number[]> {
    return findPricedServicePage(db, groupId, afterId, limit);
  }

  /**
   * Tells which of some services the storefront may sell: visible to the group and with a shop price.
   *
   * Why: feature 29: the search's one rule (`searchableIds`) needs "a shop price" for a page of ids: the typed one, else a cost above
   * zero (decision 083).
   *
   * @param db the database or a transaction
   * @param ids the service ids
   * @param groupId the storefront's retail group
   * @returns the ids among them that are visible and priced
   */
  pricedAmong(db: DbExecutor, ids: readonly number[], groupId: number): Promise<Set<number>> {
    return findPricedAmong(db, ids, groupId);
  }

  /**
   * Lists one page of the ids of the services of a category, whatever their state, after an id.
   *
   * Why: feature 29: a category change re-reads every service of the category for the search index.
   *
   * @param db the database or a transaction
   * @param categoryId the category
   * @param afterId the last id of the previous page (0 for the first)
   * @param limit the page size
   * @returns the ids, ascending
   */
  serviceIdsOfCategory(db: DbExecutor, categoryId: number, afterId: number, limit: number): Promise<number[]> {
    return findServiceIdsOfCategory(db, categoryId, afterId, limit);
  }

  /**
   * Reads the model and network option labels of some services.
   *
   * Why: feature 29, plan section 4.2: the search indexes them (never the MEP list or the supplier values).
   *
   * @param db the database or a transaction
   * @param ids the service ids
   * @returns per service id its model and network labels, in option order (a service without options is absent)
   */
  async optionLabels(
    db: DbExecutor,
    ids: readonly number[],
  ): Promise<Map<number, { models: string[]; networks: string[] }>> {
    const out = new Map<number, { models: string[]; networks: string[] }>();
    for (const row of await findOptionLabels(db, ids)) {
      const entry = out.get(row.serviceId) ?? { models: [], networks: [] };
      (row.list === 'model' ? entry.models : entry.networks).push(row.label);
      out.set(row.serviceId, entry);
    }
    return out;
  }

  /**
   * Tells which of some services have enough available inventory codes for their smallest order.
   *
   * Why: the storefront card says `in_stock` or `on_request` and never a number (feature 22).
   *
   * @param db the database or a transaction
   * @param ids the service ids
   * @returns the ids among them that are in stock
   */
  inStockIds(db: DbExecutor, ids: readonly number[]): Promise<Set<number>> {
    return findInStockIds(db, ids);
  }

  /**
   * Counts some services per category.
   *
   * @param db the database or a transaction
   * @param serviceIds the services that are public in the caller's view
   * @returns the categories that hold at least one of them, in category order
   */
  async categoriesOf(db: DbExecutor, serviceIds: readonly number[]): Promise<SellableCategory[]> {
    return countServicesByCategory(db, serviceIds);
  }

  /**
   * Puts some services in group order: the group's position (the order of `categoriesOf`), then the staff's order inside the group, then the id.
   *
   * Why: decision 090: `GET /store/v1/services?_sort=group` lists the shop in the order of the console's Product / Services table, so the
   * page can draw a header whenever the group changes. The storefront's listing query positions its rows by the list this returns.
   *
   * @param db the database or a transaction
   * @param ids the service ids to order (the caller already decided which are public)
   * @returns the ids that exist, each once, in group order
   */
  inGroupOrder(db: DbExecutor, ids: readonly number[]): Promise<number[]> {
    return findServiceIdsInGroupOrder(db, ids);
  }

  /**
   * Reads the sellable services among some ids.
   *
   * @param db the database or a transaction
   * @param ids the service ids
   * @param groupId the group whose visibility counts
   * @returns the visible services by id (an unknown, archived, disabled or hidden one is absent)
   */
  async sellable(db: DbExecutor, ids: readonly number[], groupId: number): Promise<Map<number, SellableService>> {
    const rows = await findSellableServices(db, ids, groupId);
    return new Map(
      rows.map(({ service, categoryId, categoryName }) => [
        service.id,
        {
          id: service.id,
          name: service.name,
          type: service.type,
          categoryId,
          categoryName,
          info: service.info,
          deliveryTime: service.deliveryTime,
          slaMinutes: service.slaMinutes,
          basePrice: Money.of(service.basePrice),
          minQty: service.minQty,
          maxQty: service.maxQty,
          qtyOptions: service.qtyOptions,
        },
      ]),
    );
  }

  /**
   * Reads the names of services whatever their state, as the people who buy them know them.
   *
   * Why: a checkout and the records made from it must name what the shop showed: the listing's public title (a bulk publish cleans it
   * from the supplier's name, feature 31), and only without a listing the catalog's name.
   *
   * @param db the database or a transaction
   * @param ids the service ids
   * @returns name, type and delivery time by id (an id that does not exist is absent)
   */
  async names(db: DbExecutor, ids: readonly number[]): Promise<Map<number, ServiceName>> {
    const rows = await findServiceNames(db, ids);
    const titles = await listingTitlesOf(db, ids);
    return new Map(
      rows.map((row) => [
        row.id,
        { id: row.id, name: titles.get(row.id) ?? row.name, type: row.type, deliveryTime: row.deliveryTime },
      ]),
    );
  }

  /**
   * Reads the catalog name, type, group and archive state of some services, whatever their state.
   *
   * Why: decision 089: the console names the services staff picked for a home section (also one that is switched off or archived), and
   * the write refuses a pick that does not exist or is archived. `sellable` leaves out what the shop cannot sell, which is exactly what
   * staff still need to see.
   *
   * @param db the database or a transaction
   * @param ids the service ids
   * @returns the brief by id (an id that does not exist is absent)
   */
  async briefs(db: DbExecutor, ids: readonly number[]): Promise<Map<number, ServiceBrief>> {
    const rows = await findServiceBriefs(db, ids);
    return new Map(rows.map((row) => [row.id, row]));
  }

  /**
   * Reads the names of some categories (the shop's groups), whether they are active or not.
   *
   * Why: decision 089: a home section of source `category` shows its group's name in the console, and the write checks the group exists.
   *
   * @param db the database or a transaction
   * @param ids the category ids
   * @returns the name by id (an id that does not exist is absent)
   */
  async categoryNames(db: DbExecutor, ids: readonly number[]): Promise<Map<number, string>> {
    const rows = await findCategoryNames(db, ids);
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * Reads the order fields of a service.
   *
   * @param db the database or a transaction
   * @param serviceId the service
   * @returns the fields in form order (the supplier's field name is not part of it)
   */
  async fields(db: DbExecutor, serviceId: number): Promise<SellableField[]> {
    const rows = await findServiceFields(db, serviceId);
    return rows.map((row) => ({
      id: row.id,
      sort: row.sort,
      key: row.key,
      label: row.label,
      fieldType: row.fieldType,
      options: row.options,
      required: row.required,
      regex: row.regex,
      isMainInput: row.isMainInput,
    }));
  }
}
