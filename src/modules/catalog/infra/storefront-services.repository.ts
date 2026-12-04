// Drizzle queries of the storefront's view of the catalog (feature 14a): the services a group may buy and their order fields.
// Read only; the visibility rule is the merchant catalog's (live, active, active category, group allowed).
import { type SQL, and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { type DbExecutor, bigintArray } from '../../../infra/db';
import {
  type Service,
  type ServiceField,
  type ServiceType,
  serviceCategories,
  serviceFields,
  serviceGroupPrices,
  serviceOptions,
  services,
} from '../db/schema';
import { isListedSql } from './foreign-reads.repository';
import { visibleTo } from './merchant-catalog.repository';

/** A service with its category. */
export interface SellableServiceRow {
  readonly service: Service;
  readonly categoryId: number;
  readonly categoryName: string;
}

/**
 * Reads the services of a list that a group may buy.
 *
 * @param db the database or a transaction
 * @param ids the service ids to look at
 * @param groupId the group whose visibility counts (the storefront's retail group)
 * @returns the rows that are visible; the others are simply absent
 */
export async function findSellableServices(
  db: DbExecutor,
  ids: readonly number[],
  groupId: number,
): Promise<SellableServiceRow[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      service: services,
      categoryId: serviceCategories.id,
      categoryName: serviceCategories.name,
    })
    .from(services)
    .innerJoin(serviceCategories, eq(serviceCategories.id, services.categoryId))
    .where(and(inArray(services.id, [...new Set(ids)]), visibleTo(groupId)));
  return rows;
}

/** What a buyer's own record needs to name a service, whatever its state today. */
export interface ServiceNameRow {
  readonly id: number;
  readonly name: string;
  readonly type: Service['type'];
  readonly deliveryTime: string;
}

/**
 * Reads the names of some services, live or archived, active or not.
 *
 * Why: a checkout session or an order must still say which service it was for after the service is switched off or archived.
 *
 * @param db the database or a transaction
 * @param ids the service ids
 * @returns one row per id that exists
 */
export async function findServiceNames(db: DbExecutor, ids: readonly number[]): Promise<ServiceNameRow[]> {
  if (ids.length === 0) return [];
  return db
    .select({ id: services.id, name: services.name, type: services.type, deliveryTime: services.deliveryTime })
    .from(services)
    .where(inArray(services.id, [...new Set(ids)]));
}

/** The most ids {@link findPricedServiceIds} returns: the same ceiling as a price export. */
const MAX_PRICED_IDS = 10_000;

/**
 * The smallest quantity a service accepts, as SQL: the smallest pack, else `min_qty` (the twin of `smallestOrder` in
 * domain/storefront-availability.ts). Refers to the outer table `services` by name.
 */
const NEED_SQL = sql`coalesce((select min(q) from unnest(services.qty_options) as q), services.min_qty)`;

/**
 * "The service is delivered from code stock and has enough available inventory codes for its smallest order", as a condition on the
 * outer table `services`.
 *
 * Why: feature 22 shows `in_stock` / `on_request` and filters by it; decision 069: only a service delivered from code stock takes codes
 * at placement, so only its codes count. The count is bounded by the smallest order and uses the
 * partial index `inventory_codes_available_idx (service_id, id)`, so a service with a million codes costs the same as one with
 * three. Written with the table name `services` as text so it also works in a select from `services` alone (Drizzle prints
 * columns without their table there). The domain twin is `showsInStock`.
 */
export const IN_STOCK_SQL: SQL = sql`(services.stock_delivery and (select count(*) from (select 1 from inventory_codes ic where ic.service_id = services.id and ic.status = 'available' limit ${NEED_SQL}) s) >= ${NEED_SQL})`;

/**
 * "The service has a shop price" for a group, as a condition on the outer table `services`: the group's fixed price (the shop price staff
 * typed), or an effective cost above zero (decision 083: the shop sells at the API cost unless staff typed a price).
 *
 * Why: the SQL twin of catalog's `shopPrice` (domain/service-figures.ts), which `RetailPrices.quotes` applies for the price itself, so
 * the lists of priced ids and the prices of their pages agree. Written with the table name `services` as text, like {@link IN_STOCK_SQL},
 * so the inner `id` can never be read as the price row's own.
 *
 * @param groupId the group (the storefront's retail group)
 * @returns the SQL condition
 */
export function shopPricedSql(groupId: number): SQL {
  return sql`(exists (select 1 from ${serviceGroupPrices} gp where gp.service_id = services.id and gp.group_id = ${groupId}) or services.effective_cost > 0)`;
}

/** What narrows the storefront's priced ids: service types, categories, and the stock flag. An empty list restricts nothing. */
export interface SellableFilter {
  readonly types?: readonly ServiceType[];
  readonly categoryIds?: readonly number[];
  /** `true` keeps services with enough stock, `false` the others, `undefined` all. */
  readonly inStock?: boolean | undefined;
}

/**
 * Reads the ids of the services a group may buy, that have a shop price ({@link shopPricedSql}) AND a listing that is switched on.
 *
 * Why: the storefront sells only what has a shop price: the price staff typed for the retail group, else the cost (decision 083). Since
 * nearly every service has a cost, the ceiling is applied to the listed services only (every caller keeps only those): applied before
 * the listing, it would fill with services that have no shop page and leave out listed ones with higher ids.
 *
 * @param db the database or a transaction
 * @param groupId the group (the storefront's retail group)
 * @param filter optional narrowing by type, category and stock (feature 22)
 * @param limit the ceiling (default {@link MAX_PRICED_IDS}; a test lowers it to reach it without 10 000 services)
 * @returns the service ids, ascending, at most `limit`
 */
export async function findPricedServiceIds(
  db: DbExecutor,
  groupId: number,
  filter: SellableFilter = {},
  limit: number = MAX_PRICED_IDS,
): Promise<number[]> {
  const extra: SQL[] = [];
  if (filter.types && filter.types.length > 0) extra.push(inArray(services.type, [...filter.types]));
  if (filter.categoryIds && filter.categoryIds.length > 0) {
    extra.push(inArray(services.categoryId, [...filter.categoryIds]));
  }
  if (filter.inStock === true) extra.push(IN_STOCK_SQL);
  if (filter.inStock === false) extra.push(sql`not ${IN_STOCK_SQL}`);
  const rows = await db
    .select({ id: services.id })
    .from(services)
    .innerJoin(serviceCategories, eq(serviceCategories.id, services.categoryId))
    .where(and(visibleTo(groupId), shopPricedSql(groupId), isListedSql, ...extra))
    .orderBy(asc(services.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

/**
 * Reads one page of the ids of the services a group may buy and that have a shop price ({@link shopPricedSql}), after an id.
 *
 * Why: feature 29, plan section 4.5: the search reconcile and the rebuild walk every searchable service; unlike
 * {@link findPricedServiceIds} there is no ceiling, the caller pages with the last id it got (keyset, no offset).
 *
 * @param db the database or a transaction
 * @param groupId the group (the storefront's retail group)
 * @param afterId the last id of the previous page (0 for the first)
 * @param limit the page size
 * @returns the ids, ascending
 */
export async function findPricedServicePage(
  db: DbExecutor,
  groupId: number,
  afterId: number,
  limit: number,
): Promise<number[]> {
  const rows = await db
    .select({ id: services.id })
    .from(services)
    .innerJoin(serviceCategories, eq(serviceCategories.id, services.categoryId))
    .where(and(visibleTo(groupId), shopPricedSql(groupId), gt(services.id, afterId)))
    .orderBy(asc(services.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

/**
 * Finds which of some services a group may buy and that have a shop price ({@link shopPricedSql}).
 *
 * @param db the database or a transaction
 * @param ids the service ids
 * @param groupId the group (the storefront's retail group)
 * @returns the ids among `ids` that are visible to the group and have a shop price (typed, or a cost above zero)
 */
export async function findPricedAmong(db: DbExecutor, ids: readonly number[], groupId: number): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: services.id })
    .from(services)
    .innerJoin(serviceCategories, eq(serviceCategories.id, services.categoryId))
    .where(and(inArray(services.id, [...new Set(ids)]), visibleTo(groupId), shopPricedSql(groupId)));
  return new Set(rows.map((row) => row.id));
}

/**
 * Reads one page of the ids of the services of a category, whatever their state, after an id.
 *
 * Why: feature 29, plan section 4.5: a category change (its switch, name or groups) can show or hide every service in it, so the
 * search sync re-reads them all, 500 at a time.
 *
 * @param db the database or a transaction
 * @param categoryId the category
 * @param afterId the last id of the previous page (0 for the first)
 * @param limit the page size
 * @returns the ids, ascending
 */
export async function findServiceIdsOfCategory(
  db: DbExecutor,
  categoryId: number,
  afterId: number,
  limit: number,
): Promise<number[]> {
  const rows = await db
    .select({ id: services.id })
    .from(services)
    .where(and(eq(services.categoryId, categoryId), gt(services.id, afterId)))
    .orderBy(asc(services.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

/** The labels of a service's option lists that the storefront search indexes. */
export interface OptionLabelRow {
  readonly serviceId: number;
  readonly list: 'model' | 'network';
  readonly label: string;
}

/**
 * Reads the labels of the `model` and `network` option lists of some services.
 *
 * Why: feature 29, plan section 4.2: a visitor types a model (`SM-G991B`) or a network (`Vodafone`) the service lists as an option.
 * The `mep` list and the supplier values are never read.
 *
 * @param db the database or a transaction
 * @param ids the service ids
 * @returns the labels in id order
 */
export async function findOptionLabels(db: DbExecutor, ids: readonly number[]): Promise<OptionLabelRow[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ serviceId: serviceOptions.serviceId, list: serviceOptions.list, label: serviceOptions.label })
    .from(serviceOptions)
    .where(
      and(inArray(serviceOptions.serviceId, [...new Set(ids)]), inArray(serviceOptions.list, ['model', 'network'])),
    )
    .orderBy(asc(serviceOptions.id));
  return rows as OptionLabelRow[];
}

/**
 * Finds which of some services have enough available inventory codes for their smallest order.
 *
 * @param db the database or a transaction
 * @param ids the service ids
 * @returns the ids among `ids` for which {@link IN_STOCK_SQL} holds
 */
export async function findInStockIds(db: DbExecutor, ids: readonly number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: services.id })
    .from(services)
    .where(and(inArray(services.id, [...new Set(ids)]), IN_STOCK_SQL));
  return new Set(rows.map((row) => row.id));
}

/**
 * The order of the groups (categories) on the shop: their `sort`, then their id.
 *
 * Why: one definition for the menu ({@link countServicesByCategory}) and for the list in group order
 * ({@link findServiceIdsInGroupOrder}), so the headers of the list come in the order of the menu.
 */
const CATEGORY_ORDER = [asc(serviceCategories.sort), asc(serviceCategories.id)] as const;

/** A category with the number of the given services in it. */
export interface CategoryCountRow {
  readonly id: number;
  readonly name: string;
  readonly type: ServiceType;
  readonly sort: number;
  readonly serviceCount: number;
}

/**
 * Counts some services per category.
 *
 * @param db the database or a transaction
 * @param ids the service ids to count (the caller already decided which are public)
 * @returns one row per category that holds at least one of them, ordered by `sort`, then id
 */
export async function countServicesByCategory(db: DbExecutor, ids: readonly number[]): Promise<CategoryCountRow[]> {
  if (ids.length === 0) return [];
  return db
    .select({
      id: serviceCategories.id,
      name: serviceCategories.name,
      type: serviceCategories.type,
      sort: serviceCategories.sort,
      serviceCount: sql<number>`count(*)::int`,
    })
    .from(services)
    .innerJoin(serviceCategories, eq(serviceCategories.id, services.categoryId))
    .where(inArray(services.id, [...new Set(ids)]))
    .groupBy(serviceCategories.id)
    .orderBy(...CATEGORY_ORDER);
}

/**
 * Puts some services in group order: the group's position ({@link CATEGORY_ORDER}), then the staff's order inside the group (`services.sort`,
 * then the name: the order the console's Product / Services table shows with `_sort=sort`, decision 063), then the id.
 *
 * Why: decision 090: the shop's service list in group order. The order lives here, with the groups; the storefront's listing query only
 * positions its rows by the list this returns. The names are ordered by Postgres itself, so the shop and the console never differ on
 * accents or case. The ids travel as one array parameter, so 10 000 of them are one value (see `bigintArray`).
 *
 * @param db the database or a transaction
 * @param ids the service ids to order (the caller already decided which are public)
 * @returns the ids that exist, each once, in group order (an unknown id is left out)
 */
export async function findServiceIdsInGroupOrder(db: DbExecutor, ids: readonly number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: services.id })
    .from(services)
    .innerJoin(serviceCategories, eq(serviceCategories.id, services.categoryId))
    .where(sql`${services.id} = any(${bigintArray(ids)})`)
    .orderBy(...CATEGORY_ORDER, asc(services.sort), asc(services.name), asc(services.id));
  return rows.map((row) => row.id);
}

/**
 * Reads the custom fields of a service in form order.
 *
 * @param db the database or a transaction
 * @param serviceId the service
 * @returns the fields by `sort`, then id
 */
export async function findServiceFields(db: DbExecutor, serviceId: number): Promise<ServiceField[]> {
  return db
    .select()
    .from(serviceFields)
    .where(eq(serviceFields.serviceId, serviceId))
    .orderBy(asc(serviceFields.sort), asc(serviceFields.id));
}

/** What the console's home sections need to name a picked service, whatever its state today. */
export interface ServiceBriefRow {
  readonly id: number;
  readonly name: string;
  readonly type: ServiceType;
  /** `null` only on an archived service whose group was deleted (decision 082). */
  readonly categoryId: number | null;
  /** The group's name, `''` when the service has no group. */
  readonly categoryName: string;
  readonly archived: boolean;
}

/**
 * Reads the catalog name, type, group and archive state of some services, live or archived, active or not.
 *
 * Why: decision 089: staff pick services for a home section and the console must name each pick, also one that is switched off, archived
 * or in a group the shop hides; `findSellableServices` leaves those out. The group is a left join: an archived service may have lost it.
 *
 * @param db the database or a transaction
 * @param ids the service ids
 * @returns one row per id that exists
 */
export async function findServiceBriefs(db: DbExecutor, ids: readonly number[]): Promise<ServiceBriefRow[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: services.id,
      name: services.name,
      type: services.type,
      categoryId: services.categoryId,
      categoryName: serviceCategories.name,
      archivedAt: services.archivedAt,
    })
    .from(services)
    .leftJoin(serviceCategories, eq(serviceCategories.id, services.categoryId))
    .where(inArray(services.id, [...new Set(ids)]));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    categoryId: row.categoryId,
    categoryName: row.categoryName ?? '',
    archived: row.archivedAt !== null,
  }));
}

/**
 * Reads the names of some categories (groups), active or not.
 *
 * Why: decision 089: a home section of source `category` names its group; the console shows the name and the write checks the group exists.
 *
 * @param db the database or a transaction
 * @param ids the category ids
 * @returns one row per id that exists
 */
export async function findCategoryNames(
  db: DbExecutor,
  ids: readonly number[],
): Promise<Array<{ id: number; name: string }>> {
  if (ids.length === 0) return [];
  return db
    .select({ id: serviceCategories.id, name: serviceCategories.name })
    .from(serviceCategories)
    .where(inArray(serviceCategories.id, [...new Set(ids)]));
}
