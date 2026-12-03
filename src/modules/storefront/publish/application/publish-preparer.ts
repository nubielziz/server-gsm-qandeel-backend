// PublishPreparer: the worker's side of a new publish run (feature 31, plan 31 section 6.1; decision 083): claims a `preparing` run, takes
// the services of its scope, names and evaluates every one, and closes the run `queued`, so its apply publishes the ready rows and gives
// every other row its reason. It writes only the run and its rows: nothing a visitor or a merchant can see.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../../../common/clock';
import { DbService } from '../../../../infra/db';
import { supplierServiceNamesOf } from '../../../catalog';
import { AuditService } from '../../../platform';
import type { ListingPublishRun } from '../../db/schema';
import { listingNamesOfAll } from '../../infra/listing.repository';
import { type BatchInput, assignSlugs, nameAll } from '../domain/naming';
import { type DraftRow, buildDraftRow, namingTypeOf, withNameFallback } from '../domain/publish-draft';
import { MAX_PUBLISH_ITEMS, type PublishScope, overLimitDetail } from '../domain/publish-item';
import { publishRunLabel, runErrorText } from '../domain/publish-run';
import {
  type PrepareWorker,
  beatPrepare,
  claimPrepare,
  closePrepare,
  countDraftRows,
  deleteDraftItems,
  failPrepare,
  failUnfinishedItems,
  insertDraftItems,
  insertSkippedItems,
  writeDraftRows,
  writeRunCounts,
} from '../infra/publish.repository';
import { type DraftFacts, PublishDraftFacts } from './publish-draft-facts';
import { PublishOutbox } from './publish-outbox';
import { type ScopedService, collectScope, writeScopeRowsInSavepoint } from './publish-scope';

/** How a call of {@link PublishPreparer.run} ended. */
export type PublishPrepareOutcome = 'not_preparing' | 'stopped' | 'draft' | 'queued' | 'failed';

/** Rows inserted in one statement (plan 31 section 6.1 step 3). */
const INSERT_BATCH = 500;

/** Services read, evaluated and heartbeaten in one page (plan 31 section 6.1 step 5). */
const EVALUATE_PAGE = 500;

/** Rows one `UPDATE ... FROM (VALUES ...)` writes (plan 31 section 6.1 step 5). */
const WRITE_BATCH = 200;

/** The options of {@link PublishPreparer.run}. */
export interface PreparePublishOptions {
  /** The most services the run takes (default {@link MAX_PUBLISH_ITEMS}); a test lowers it to reach the cut without 5000 services. */
  readonly maxItems?: number;
}

/**
 * What a run says when its scope held more services than a run takes.
 *
 * Why: plan 31 section 6.1 step 2: a hand-over may cover more services than a run takes; the run takes the first `limit` services and
 * keeps this sentence in its `error`, so the log of the run says the rest are not in it (decision 083: each of them ends `skipped`
 * with the reason `over_limit`).
 *
 * @param limit the most services the run takes
 * @returns the sentence the run keeps in `error`
 */
export const scopeTruncatedError = (limit: number): string =>
  `The choice has more than ${limit} services. This run holds the first ${limit}.`;

const errorText = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));

/** Splits a list into pages. */
function pagesOf<T>(list: readonly T[], size: number): T[][] {
  const pages: T[][] = [];
  for (let at = 0; at < list.length; at += size) pages.push(list.slice(at, at + size));
  return pages;
}

/**
 * Prepares a publish run.
 *
 * Why: plan 31 section 6.1 (the model is Quick add, fact 9) and decision 083: the hand-over only inserts the run and writes the outbox event;
 * this does the slow work in the worker (queue `imports`, job `publish_prepare`). Detection is in memory over the whole run, because the cut
 * of a title and the uniqueness of titles and slugs need every title (3.5). Each row is evaluated on the facts of now with its own cost as
 * the cost of now; apply judges every ready row again on its locked service. Nothing is fixed automatically: a row in `review` or
 * `blocked` is not ticked, and the apply gives it its reason. A run takes at most `MAX_PUBLISH_ITEMS` services: the ones past it get a
 * row `skipped: over_limit` at once. Every write after the claim requires this worker's claim (`PrepareWorker`), so a worker that only
 * slept while the lost-work reconcile took the run up writes nothing more. A preparation that fails closes the run `failed` and gives
 * every service of its scope without a result `skipped: failed`, so the owner sees why it is not on the shop.
 *
 * Side effects: `listing_publish_runs` is claimed, beaten and closed; `listing_publish_items` are inserted and written; for an automatic
 * run, one `storefront.publish_apply` outbox event and one audit row by `system`. No service, listing, price, search document or cache
 * key is touched, and the catalog price version does not move.
 *
 * @see docs/decisions/083-automatic-shop-publish-and-cost-prices.md (point 4)
 * @see docs/queues.md (imports)
 */
@Injectable()
export class PublishPreparer {
  private readonly logger = new Logger(PublishPreparer.name);

  constructor(
    private readonly db: DbService,
    private readonly facts: PublishDraftFacts,
    private readonly outbox: PublishOutbox,
    private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Prepares a run.
   *
   * Idempotent: only a `preparing` run that nobody claimed is taken, so a second delivery or a second worker does nothing.
   *
   * @param runId the `listing_publish_runs` row
   * @param options the test seam
   * @returns `not_preparing` when there was nothing to claim; `stopped` when the run moved on while it was prepared (nothing more was
   *   written); `queued` for an automatic run (every run since decision 083), `draft` for a run of the old console screens
   * @throws {Error} what an unexpected error threw, after the run was closed `failed` and its rows given `skipped: failed` (the job shows
   *   in the failed list, and a repeat finds the run claimed)
   */
  async run(runId: number, options: PreparePublishOptions = {}): Promise<PublishPrepareOutcome> {
    const run = await claimPrepare(this.db.db, runId, this.clock.now());
    if (run === undefined) return 'not_preparing';
    const worker: PrepareWorker = { runId, claimedAt: run.prepareClaimedAt! };
    const limit = options.maxItems ?? MAX_PUBLISH_ITEMS;
    try {
      return await this.prepare(run, worker, limit);
    } catch (error) {
      this.logger.error(`Publish run ${runId} could not be prepared: ${errorText(error)}`);
      // A failing close must not hide the error that brought us here; the run then stays `preparing` (the reconcile takes it up).
      await this.fail(run, worker, limit, runErrorText(error)).catch((closeError: unknown) => {
        this.logger.error(`Publish run ${runId} could not be closed: ${errorText(closeError)}`);
      });
      throw error;
    }
  }

  /** The steps 2 to 6 of plan 31 section 6.1. */
  private async prepare(run: ListingPublishRun, worker: PrepareWorker, limit: number): Promise<PublishPrepareOutcome> {
    const db = this.db.db;
    const runId = run.id;
    const scope = run.scope as unknown as PublishScope;
    const { services, over, truncated } = await collectScope(db, scope, limit);

    // Step 3: the rows, in batches; the services past the most a run takes get their result at once (decision 083).
    for (const batch of pagesOf(services, INSERT_BATCH)) {
      await insertDraftItems(
        db,
        batch.map((service) => ({ runId, serviceId: service.serviceId })),
      );
      if (!(await beatPrepare(db, worker, this.clock.now()))) return 'stopped';
    }
    const overLimit = { reason: 'over_limit', detail: overLimitDetail(limit) };
    for (const batch of pagesOf(over, INSERT_BATCH)) {
      await insertSkippedItems(
        db,
        runId,
        batch.map((service) => service.serviceId),
        overLimit,
        this.clock.now(),
      );
      if (!(await beatPrepare(db, worker, this.clock.now()))) return 'stopped';
    }

    // Step 4: the facts of every service (a page at a time), then the naming of the whole run.
    const known = new Map<number, DraftFacts>();
    for (const page of pagesOf(services, EVALUATE_PAGE)) {
      const ids = page.map((service) => service.serviceId);
      const read = await this.facts.read(db, ids);
      for (const [id, facts] of read) known.set(id, facts);
      // A service archived since its row was inserted has nothing to judge: a run holds live services only.
      await deleteDraftItems(
        db,
        runId,
        ids.filter((id) => !read.has(id)),
      );
      if (!(await beatPrepare(db, worker, this.clock.now()))) return 'stopped';
    }
    const live = services.filter((service) => known.has(service.serviceId));
    const rows = await this.detect(live, known);
    if (!(await beatPrepare(db, worker, this.clock.now()))) return 'stopped';

    // Step 5: the evaluation, a page at a time; one write per WRITE_BATCH rows.
    const evaluatedAt = this.clock.now();
    for (const page of pagesOf(rows, EVALUATE_PAGE)) {
      for (const chunk of pagesOf(page, WRITE_BATCH)) await writeDraftRows(db, runId, chunk, evaluatedAt);
      if (!(await beatPrepare(db, worker, this.clock.now()))) return 'stopped';
    }

    return this.close(run, worker, truncated ? scopeTruncatedError(limit) : null);
  }

  /**
   * Closes a run whose preparation failed (plan 31 section 6.1 step 7; decision 083): `failed` with the error, guarded on this worker's
   * claim; the rows of its scope it had not written yet are written (in a savepoint: a scope that cannot be read leaves the rows that
   * exist), every row without a result ends `skipped: failed`, and the counters say so. One transaction.
   */
  private fail(run: ListingPublishRun, worker: PrepareWorker, limit: number, error: string): Promise<void> {
    const now = this.clock.now();
    return this.db.runInTransaction(async ({ tx }) => {
      if (!(await failPrepare(tx, worker, error, now))) return;
      const unwritten = await writeScopeRowsInSavepoint(tx, run.id, run.scope as unknown as PublishScope, limit, now);
      if (unwritten !== undefined) {
        this.logger.error(`Publish run ${run.id}: the rows of its scope could not be written: ${errorText(unwritten)}`);
      }
      await failUnfinishedItems(tx, run.id, now);
      await writeRunCounts(tx, run.id);
    });
  }

  /**
   * Names the whole run and builds every row (plan 31 section 6.1 step 4 and the evaluation of step 5, which is pure). A row the naming
   * left without a title or an address falls back to the service's name, then its supplier service's name (decision 085,
   * `withNameFallback`; the supplier names are read only for those rows). The slugs are assigned over every row, against the listings'
   * slugs.
   */
  private async detect(live: readonly ScopedService[], known: ReadonlyMap<number, DraftFacts>): Promise<DraftRow[]> {
    const listings = await listingNamesOfAll(this.db.db);
    const inputs: BatchInput[] = live.map((service) => {
      const draft = known.get(service.serviceId)!;
      return {
        name: draft.service.name,
        type: namingTypeOf(draft.service.type, draft.service.hasMainInput),
        group: draft.service.categoryName,
      };
    });
    const named = nameAll(inputs, { listingTitles: listings.map((listing) => listing.publicTitle) });
    const untitled = live.filter((_service, index) => named[index]!.title === '' || named[index]!.slugBase === '');
    const supplierNames = await supplierServiceNamesOf(
      this.db.db,
      untitled.map((service) => service.serviceId),
    );
    live.forEach((service, index) => {
      named[index] = withNameFallback(named[index]!, {
        serviceId: service.serviceId,
        serviceName: known.get(service.serviceId)!.service.name,
        supplierName: supplierNames.get(service.serviceId) ?? null,
      });
    });
    const assigned = assignSlugs(
      live.map((service, index) => ({ id: service.serviceId, slugBase: named[index]!.slugBase })),
      new Set(listings.map((listing) => listing.slug)),
    );
    return live.map((service, index) => {
      const draft = known.get(service.serviceId)!;
      return buildDraftRow({
        serviceId: service.serviceId,
        named: named[index]!,
        assigned: assigned[index]!,
        facts: draft.facts,
        price: draft.price,
      });
    });
  }

  /**
   * Closes the prepare (plan 31 section 6.1 step 6): the total from the rows and `prepared_at`. An automatic run becomes `queued` with
   * the apply event and the start audit row by `system`, whatever it ticked (decision 083: the apply gives every row that is not
   * published its reason); a run of the old console screens becomes a `draft`. Guarded on `preparing`: a run that moved on meanwhile
   * stays as it is and nothing else is written.
   */
  private close(run: ListingPublishRun, worker: PrepareWorker, note: string | null): Promise<PublishPrepareOutcome> {
    return this.db.runInTransaction(async ({ tx }) => {
      const counts = await countDraftRows(tx, run.id);
      const status = run.auto ? 'queued' : 'draft';
      const closed = await closePrepare(tx, worker, {
        status,
        total: counts.total,
        error: note,
        now: this.clock.now(),
      });
      if (closed === undefined) return 'stopped';
      if (status === 'queued') {
        await this.outbox.applyRequested(tx, run.id);
        await this.audit.record(tx, {
          action: 'started publishing to the storefront',
          entityType: 'publish_run',
          entityId: run.id,
          entityLabel: publishRunLabel(run.id),
          after: {
            scope: closed.scope,
            total: counts.total,
            included: counts.included,
            listed: closed.listed,
            source: closed.source,
            resumed: false,
            requestedBy: closed.requestedBy,
          },
        });
      }
      return status;
    });
  }
}
