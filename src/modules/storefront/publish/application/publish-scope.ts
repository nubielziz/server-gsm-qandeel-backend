// The services a publish run's scope covers (feature 31, plan 31 section 6.1; decision 083): the walk in pages the preparer builds its
// rows from, and the rows of a run that stopped before its preparation wrote them. Two scopes are left: the services an import or a
// switch-on handed over, and the services a Quick add run created.
import type { DbExecutor } from '../../../../infra/db';
import { SCOPE_PAGE_SIZE, serviceIdsOfImportRun } from '../../../catalog';
import { liveServiceIdsAmong } from '../../infra/foreign-reads.repository';
import { servicesWithListing } from '../../infra/listing.repository';
import { type PublishScope, overLimitDetail } from '../domain/publish-item';
import { insertDraftItems, insertSkippedItems } from '../infra/publish.repository';

/** One service of a scope. */
export interface ScopedService {
  readonly serviceId: number;
}

/** The page of the "services" scope: how many handed-over ids one read of their liveness takes. */
const SERVICES_PAGE = 500;

/** Drops the ids that have a listing: a run's rows are the services still to publish. */
async function withoutListing(db: DbExecutor, ids: readonly number[]): Promise<number[]> {
  const listed = await servicesWithListing(db, ids);
  return ids.filter((id) => !listed.has(id));
}

/**
 * Walks the services of a scope in pages, in id order.
 *
 * Why: plan 31 section 6.1 step 2 and decision 083: the rows of a run are the live services of the scope that have no listing (a
 * switched-off listing counts as a listing: the hand-over switched it on instead). The scope `services` is the list an import or a
 * switch-on handed over; the scope `quickAddRun` is walked in keyset pages of {@link SCOPE_PAGE_SIZE} through the catalog. A scope of
 * another kind (a run of the old console screens) holds nothing.
 *
 * Side effects: none (reads only, no lock).
 *
 * @param db the database or a transaction
 * @param scope the scope as stored on the run
 * @returns the pages, each in ascending service id order
 */
export async function* scopePages(db: DbExecutor, scope: PublishScope): AsyncGenerator<ScopedService[]> {
  switch (scope.kind) {
    case 'services': {
      const ids = [...new Set(scope.serviceIds)].sort((a, b) => a - b);
      for (let at = 0; at < ids.length; at += SERVICES_PAGE) {
        const slice = ids.slice(at, at + SERVICES_PAGE);
        const live = await liveServiceIdsAmong(db, slice);
        const page = await withoutListing(
          db,
          slice.filter((id) => live.has(id)),
        );
        if (page.length > 0) yield page.map((serviceId) => ({ serviceId }));
      }
      return;
    }
    case 'quickAddRun': {
      let after = 0;
      for (;;) {
        const ids = await serviceIdsOfImportRun(db, scope.runId, after, SCOPE_PAGE_SIZE);
        if (ids.length === 0) return;
        after = ids[ids.length - 1]!;
        const page = await withoutListing(db, ids);
        if (page.length > 0) yield page.map((serviceId) => ({ serviceId }));
      }
    }
    default:
      return;
  }
}

/** The services of a scope, cut at the most a run takes. */
export interface CollectedScope {
  /** The first `limit` services in id order: the rows the run prepares and publishes. */
  readonly services: ScopedService[];
  /** The services past `limit`, in id order: the run does not try them, and they end `skipped: over_limit` (decision 083). */
  readonly over: ScopedService[];
  /** Whether there were more than `limit` services (`over` is not empty). */
  readonly truncated: boolean;
}

/**
 * Collects the services of a scope, the first `limit` to take and the ones past them.
 *
 * Why: plan 31 section 6.1 step 2: a hand-over may cover more services than a run takes; the run takes the first `limit` and says so.
 * Decision 083: the ones past them still get a row with a result and a reason, so the owner sees why they are not on the shop.
 *
 * @param db the database or a transaction
 * @param scope the scope as stored on the run
 * @param limit the most services to take
 * @returns the first `limit` services in id order, the rest, and whether there were more
 */
export async function collectScope(db: DbExecutor, scope: PublishScope, limit: number): Promise<CollectedScope> {
  const services: ScopedService[] = [];
  const over: ScopedService[] = [];
  for await (const page of scopePages(db, scope)) {
    for (const service of page) (services.length < limit ? services : over).push(service);
  }
  return { services, over, truncated: over.length > 0 };
}

/** Rows one insert of {@link writeScopeRows} takes. */
const ROW_BATCH = 500;

/**
 * Writes a row for every service of a run's scope that has none: the first `limit` without a result, the ones past it `skipped` with the
 * reason `over_limit`.
 *
 * Why: decision 083: a run whose preparation stopped (it failed, or the lost-work reconcile gave it up) may not have written the rows of
 * its scope yet; the services still need a row, so the result the caller writes next (`failUnfinishedItems`) tells the owner. Inserts
 * that meet a row already there change nothing.
 *
 * Side effects: inserts `listing_publish_items` rows.
 *
 * @param db the caller's transaction (or a savepoint of it)
 * @param runId the run
 * @param scope the scope as stored on the run
 * @param limit the most services the run takes
 * @param now the clock's time (`finished_at` of a row past the limit)
 */
export async function writeScopeRows(
  db: DbExecutor,
  runId: number,
  scope: PublishScope,
  limit: number,
  now: Date,
): Promise<void> {
  const { services, over } = await collectScope(db, scope, limit);
  for (let at = 0; at < services.length; at += ROW_BATCH) {
    await insertDraftItems(
      db,
      services.slice(at, at + ROW_BATCH).map((service) => ({ runId, serviceId: service.serviceId })),
    );
  }
  const outcome = { reason: 'over_limit', detail: overLimitDetail(limit) };
  for (let at = 0; at < over.length; at += ROW_BATCH) {
    await insertSkippedItems(
      db,
      runId,
      over.slice(at, at + ROW_BATCH).map((service) => service.serviceId),
      outcome,
      now,
    );
  }
}

/**
 * {@link writeScopeRows} in a savepoint of the caller's transaction: a scope that cannot be read leaves the rows that exist, and the
 * caller still closes the run.
 *
 * Why: decision 083: a run that stops is closed `failed` whatever happens to its rows; the rows written are the best it can do.
 *
 * Side effects: inserts `listing_publish_items` rows, or nothing.
 *
 * @param tx the caller's transaction
 * @param runId the run
 * @param scope the scope as stored on the run
 * @param limit the most services the run takes
 * @param now the clock's time
 * @returns the error that rolled the savepoint back, or `undefined` when every row was written
 */
export async function writeScopeRowsInSavepoint(
  tx: DbExecutor,
  runId: number,
  scope: PublishScope,
  limit: number,
  now: Date,
): Promise<unknown> {
  try {
    await tx.transaction((savepoint) => writeScopeRows(savepoint, runId, scope, limit, now));
    return undefined;
  } catch (error) {
    return error;
  }
}
