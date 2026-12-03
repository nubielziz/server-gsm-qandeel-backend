// The catalog's reads for the publish runs (feature 31, plan 31 sections 3.2 and 6.1): whether a service can be fulfilled now by a
// supplier or, decision 069, by its code stock (`supplyStates`), the services a Quick add run created, in keyset pages, and the name of
// a service's first supplier service (`supplierServiceNamesOf`, the title a row falls back to, decision 085). Decision 083
// removed the staff routes, and with them the scopes of a category, a supplier and every live service and their existence checks.
//
// DEVIATION to resolve when suppliers exports a read: decision 016 wants this through the suppliers' public service. The
// storefront cannot import suppliers (suppliers imports orders, orders imports storefront: a cycle, decision 032), and the catalog
// already reads `service_supplier_links`, `supplier_services` and `suppliers` in SQL next to `recomputeEffectiveCost`
// (`effective-cost.ts`), so this file reads the same tables with plain selects. Nothing outside this file knows.
import { and, asc, eq, exists, gt, inArray, isNull, sql } from 'drizzle-orm';
import { type DbExecutor, schema as s } from '../../../infra/db';
import { type SupplyState, supplyStateOf } from '../domain/code-stock';
import { hasAvailableCodeSql } from '../infra/inventory.repository';

/**
 * Tells, for several services, whether each can be fulfilled now: by a supplier, or, for a service delivered from code stock, by an
 * available code.
 *
 * Why: plan 31 section 3.2: the shop's sellable rule does not look at the supplier, so a service with no usable supplier link could
 * be listed and sold, and the paid order would wait in `needs_attention`. The publisher refuses such a row (`supplier_unavailable`)
 * when the service is fulfilled automatically. The rule is `pickLink`'s (suppliers/domain/link-selection.ts) without the price test:
 * an active link whose supplier is `active` and whose supplier service is still available. Decision 069: a service delivered from
 * code stock with an available code is supplied without one, and one with neither reads `out_of_stock` (`supplyStateOf`).
 *
 * Side effects: none (reads only, no lock).
 *
 * @param db the database or the caller's transaction
 * @param serviceIds the services
 * @returns one state per service id asked (an unknown service reads `no_link`)
 */
export async function supplyStates(db: DbExecutor, serviceIds: readonly number[]): Promise<Map<number, SupplyState>> {
  const ids = [...new Set(serviceIds)];
  const out = new Map<number, SupplyState>(ids.map((id) => [id, 'no_link']));
  if (ids.length === 0) return out;
  const links = new Map<number, { active: boolean; usable: boolean }>();
  const rows = await db
    .select({
      serviceId: s.serviceSupplierLinks.serviceId,
      supplierStatus: s.suppliers.status,
      available: s.supplierServices.isAvailable,
    })
    .from(s.serviceSupplierLinks)
    .innerJoin(s.supplierServices, eq(s.supplierServices.id, s.serviceSupplierLinks.supplierServiceId))
    .innerJoin(s.suppliers, eq(s.suppliers.id, s.supplierServices.supplierId))
    .where(and(inArray(s.serviceSupplierLinks.serviceId, ids), eq(s.serviceSupplierLinks.isActive, true)));
  for (const row of rows) {
    const seen = links.get(row.serviceId) ?? { active: false, usable: false };
    links.set(row.serviceId, {
      active: true,
      usable: seen.usable || (row.supplierStatus === 'active' && row.available),
    });
  }
  // One select over the services: the flag, and whether one code is available (the partial index stops at the first).
  const stock = await db
    .select({
      id: s.services.id,
      stockDelivery: s.services.stockDelivery,
      hasCode: hasAvailableCodeSql,
    })
    .from(s.services)
    .where(inArray(s.services.id, ids));
  const stocked = new Map(stock.map((row) => [row.id, row]));
  for (const id of ids) {
    const link = links.get(id);
    const service = stocked.get(id);
    out.set(
      id,
      supplyStateOf({
        activeLink: link?.active ?? false,
        usableLink: link?.usable ?? false,
        stockDelivery: service?.stockDelivery ?? false,
        availableCodes: service?.hasCode === true ? 1 : 0,
      }),
    );
  }
  return out;
}

/** The most ids one page of a scope read returns: the keyset page of plan 31 section 6.1. */
export const SCOPE_PAGE_SIZE = 1000;

/**
 * Reads the ids of the live services a Quick add run created, after an id, in id order.
 *
 * Why: plan 31 sections 4.3 and 6.1: the scope `quickAddRun` of the Quick add hand-over. The exact record of "what this run made" is the link a Quick add
 * writes with its service (`service_supplier_links.import_run_id`, written by `insertFirstLink`).
 *
 * The column arrived with migration `0045_quick_add_publish` (suppliers' schema, written by `insertFirstLink`). A service whose chain
 * staff replaced keeps the link that stayed, so it stays in its run; one whose Quick add link was removed has left it.
 *
 * Side effects: none (reads only, no lock).
 *
 * @param db the database or a transaction
 * @param runId the Quick add run (`supplier_import_runs.id`)
 * @param afterId the last id of the previous page, or 0
 * @param limit the page size (at most {@link SCOPE_PAGE_SIZE})
 * @returns the ids in ascending order
 */
export async function serviceIdsOfImportRun(
  db: DbExecutor,
  runId: number,
  afterId: number,
  limit: number,
): Promise<number[]> {
  const created = db
    .select({ one: sql`1` })
    .from(s.serviceSupplierLinks)
    .where(and(eq(s.serviceSupplierLinks.serviceId, s.services.id), eq(s.serviceSupplierLinks.importRunId, runId)));
  const rows = await db
    .select({ id: s.services.id })
    .from(s.services)
    .where(and(isNull(s.services.archivedAt), gt(s.services.id, afterId), exists(created)))
    .orderBy(asc(s.services.id))
    .limit(Math.min(limit, SCOPE_PAGE_SIZE));
  return rows.map((row) => row.id);
}

/**
 * Reads, for several services, the name of the supplier service of each one's first supplier link.
 *
 * Why: decision 085: a publish row whose service name gives no shop title (and no address) falls back to the supplier service's name. The
 * first link is the one the dispatch tries first: an active link before an inactive one, then by priority, then by id.
 *
 * Side effects: none (reads only, no lock).
 *
 * @param db the database or a transaction
 * @param serviceIds the services
 * @returns the name by service id; a service without a link is absent
 */
export async function supplierServiceNamesOf(
  db: DbExecutor,
  serviceIds: readonly number[],
): Promise<Map<number, string>> {
  const ids = [...new Set(serviceIds)];
  if (ids.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([s.serviceSupplierLinks.serviceId], {
      serviceId: s.serviceSupplierLinks.serviceId,
      name: s.supplierServices.name,
    })
    .from(s.serviceSupplierLinks)
    .innerJoin(s.supplierServices, eq(s.supplierServices.id, s.serviceSupplierLinks.supplierServiceId))
    .where(inArray(s.serviceSupplierLinks.serviceId, ids))
    .orderBy(
      s.serviceSupplierLinks.serviceId,
      sql`${s.serviceSupplierLinks.isActive} desc`,
      asc(s.serviceSupplierLinks.priority),
      asc(s.serviceSupplierLinks.id),
    );
  return new Map(rows.map((row) => [row.serviceId, row.name]));
}
