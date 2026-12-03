// The statements of the publish run engine on its two tables (feature 31, plan 31 sections 6.1, 6.2 and 6.5; decision 083): the insert
// of an automatic run and of its rows, the claim and the guarded writes of the preparing worker, the claim of an apply and every write its
// worker makes (each requires the number its claim returned), and the reads of the lost-work reconcile. Lock order, everywhere: the
// service row, the run row, the item row, the listing rows. Decision 083 removed the staff routes, so nothing here edits, cancels,
// resumes, copies or switches a run; the reconcile takes up or gives up automatic runs only. Decision 085 adds the read of the services its
// one-time retry hands to a new automatic run.
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../../../infra/db';
import {
  type ListingPublishItem,
  type ListingPublishRun,
  type NewListingPublishItem,
  type NewListingPublishRun,
  type PublishItemResult,
  type PublishRunStatus,
  listingPublishItems as items,
  listingPublishRuns as runs,
  serviceListings,
} from '../../db/schema';
import type { DraftRow } from '../domain/publish-draft';
import { REMOVED_HOLD_REASONS, REVIEW_FLAGS, RUN_STOPPED_DETAIL } from '../domain/publish-item';

/** A worker of a run: the run, and the number its claim returned. Every write of the worker requires both. */
export interface RunWorker {
  readonly runId: number;
  /** `listing_publish_runs.attempt` as the worker's claim left it. */
  readonly attempt: number;
}

/** The worker that prepares a run: the run, and the claim time its claim wrote. Every write of the worker requires both. */
export interface PrepareWorker {
  readonly runId: number;
  /** `listing_publish_runs.prepare_claimed_at` as the worker's claim wrote it. */
  readonly claimedAt: Date;
}

/** What a worker reads of its run under the run row lock. */
export interface HeldRun {
  /** Whether the run switches its listings on. */
  readonly listed: boolean;
  /** The staff member who asked, or `null`. */
  readonly requestedBy: number | null;
}

/** A row of a run still to publish. */
export interface PendingItem {
  readonly id: number;
  readonly serviceId: number;
}

/** What a row ended as. */
export interface ItemResult {
  readonly result: PublishItemResult;
  /** One of `PUBLISH_RESULT_REASONS`, or `null` for `published`. */
  readonly reason: string | null;
  readonly detail: string | null;
  readonly listingId: number | null;
  /** The retail price of the published listing, as wire text. */
  readonly publishedPrice: string | null;
}

/** The rows of a run by their result. */
export interface ItemResultCounts {
  readonly published: number;
  readonly skipped: number;
  readonly refused: number;
  /** Rows without a result. */
  readonly pending: number;
}

/** What the close of an apply writes. */
export interface ApplyClosing {
  readonly status: Extract<PublishRunStatus, 'succeeded' | 'failed'>;
  readonly error: string | null;
  readonly counts: ItemResultCounts;
  readonly now: Date;
}

/** The apply of this worker is still the run's: the guard of every write it makes. */
const isApplyOf = (worker: RunWorker) =>
  and(eq(runs.id, worker.runId), eq(runs.status, 'running'), eq(runs.attempt, worker.attempt));

/**
 * The preparation of this worker is still the run's: the guard of every write it makes. A preparation the lost-work reconcile took up
 * had its claim cleared and claimed again with a later time, so a worker that only slept finds no row.
 */
const isPrepareOf = (worker: PrepareWorker) =>
  and(
    eq(runs.id, worker.runId),
    eq(runs.status, 'preparing'),
    sql`${runs.prepareClaimedAt} = ${worker.claimedAt.toISOString()}::timestamptz`,
  );

/** The heartbeat of a claimed run is older than `staleBefore`: its worker stopped. */
const staleSince = (staleBefore: Date) => sql`${runs.heartbeatAt} < ${staleBefore.toISOString()}::timestamptz`;

/**
 * Claims a queued run for this worker: `running`, and the next `attempt`.
 *
 * Why: plan 31 section 6.2 step 1: the claim counts, so a worker whose number is no longer the row's writes nothing. Two deliveries of
 * the job (the lost-work reconcile asks again, decision 055) meet here, and one finds no `queued` row.
 *
 * Side effects: updates the run.
 *
 * @param db the database
 * @param runId the run
 * @param now the clock's time (`started_at` of the first claim, the heartbeat)
 * @returns the claimed run (`attempt` is this worker's number), or `undefined` when it was not `queued`
 */
export async function claimApply(db: DbExecutor, runId: number, now: Date): Promise<ListingPublishRun | undefined> {
  const [row] = await db
    .update(runs)
    .set({
      status: 'running',
      attempt: sql`${runs.attempt} + 1`,
      startedAt: sql`coalesce(${runs.startedAt}, ${now.toISOString()}::timestamptz)`,
      heartbeatAt: now,
    })
    .where(and(eq(runs.id, runId), eq(runs.status, 'queued')))
    .returning();
  return row;
}

/**
 * Takes the run row `FOR SHARE`, when the apply is still this worker's.
 *
 * Why: plan 31 sections 6.2 and 6.5: every row transaction of the worker holds it from here to its commit. The close takes the row
 * `FOR UPDATE`, so it waits for the row in flight and never counts the rows while one is changing. Under read committed a row changed
 * while this waited is judged again in its new version, so a claim that just committed is seen.
 *
 * Side effects: a row lock until the end of the transaction.
 *
 * @param tx the transaction (it holds the service row, when it has one)
 * @param worker the worker
 * @returns what the worker needs of the run, or `undefined` when the run was closed or claimed again: the worker stops
 */
export async function holdApply(tx: DbExecutor, worker: RunWorker): Promise<HeldRun | undefined> {
  const [row] = await tx
    .select({ listed: runs.listed, requestedBy: runs.requestedBy })
    .from(runs)
    .where(isApplyOf(worker))
    .for('share');
  return row;
}

/**
 * Takes the run row `FOR UPDATE` for the close of this worker's apply.
 *
 * Why: plan 31 section 6.2 step 5: the three counters are read from the rows after this, so no row in flight can be missing from them.
 *
 * Side effects: a row lock until the end of the transaction.
 *
 * @param tx the close's transaction
 * @param worker the worker
 * @returns false when the apply is no longer this worker's
 */
export async function lockApply(tx: DbExecutor, worker: RunWorker): Promise<boolean> {
  const rows = await tx.select({ id: runs.id }).from(runs).where(isApplyOf(worker)).for('update');
  return rows.length > 0;
}

/**
 * Moves the heartbeat of this worker's apply.
 *
 * Why: plan 31 section 6.2 step 3: a live run without a heartbeat for five minutes reads as stalled, and the guard tells the worker that
 * it lost the run.
 *
 * Side effects: updates the run.
 *
 * @param db the database
 * @param worker the worker
 * @param now the clock's time
 * @returns false when the apply is no longer this worker's: it stops
 */
export async function beatApply(db: DbExecutor, worker: RunWorker, now: Date): Promise<boolean> {
  const rows = await db.update(runs).set({ heartbeatAt: now }).where(isApplyOf(worker)).returning({ id: runs.id });
  return rows.length > 0;
}

/**
 * Closes this worker's apply.
 *
 * Why: plan 31 section 6.2 step 5: `succeeded` or `failed`, with the counters from the rows. No row: a newer claim came first, and the
 * worker writes nothing else. A `succeeded` close with no error of its own leaves `error` as it is, so a
 * run that took only the first services of its scope still says so after it published them.
 *
 * Side effects: updates the run.
 *
 * @param tx the close's transaction, holding the run row ({@link lockApply})
 * @param worker the worker
 * @param closing the status, the error and the counters
 * @returns the closed run, or `undefined` when the apply is no longer this worker's
 */
export async function closeApply(
  tx: DbExecutor,
  worker: RunWorker,
  closing: ApplyClosing,
): Promise<ListingPublishRun | undefined> {
  const [row] = await tx
    .update(runs)
    .set({
      status: closing.status,
      // A run that ends well says nothing of its own, so what `error` holds stays: the note that its scope was cut at the most a run takes
      // (plan 31 section 6.1 step 2). A failure writes its own text.
      ...(closing.status === 'succeeded' && closing.error === null ? {} : { error: closing.error }),
      publishedCount: closing.counts.published,
      skippedCount: closing.counts.skipped,
      refusedCount: closing.counts.refused,
      finishedAt: closing.now,
      heartbeatAt: closing.now,
    })
    .where(isApplyOf(worker))
    .returning();
  return row;
}

/**
 * Finds the services whose latest automatic publish attempt with a result ended with one of some reasons, that have no listing and that no
 * automatic run is working on.
 *
 * Why: decision 085: the one-time retry of the reasons it removed. The latest attempt is read as the catalog's `publishFailure` reads it
 * (rows of automatic runs only, with a result, newest `finished_at` first, then `updated_at`, then the row id), so the retry takes exactly
 * the services whose failure names a removed reason; `left_out` rows of old staff runs (`auto` false) are not attempts. A service is never
 * put in two live automatic runs at once, so one that a live automatic run holds is left out, and that run settles it under the new rules:
 * a `preparing` run (the service in its scope, or a row without a result) is prepared by the new code; a `queued` or `running` run that
 * the old code prepared is applied by the new code, whose apply ticks the rows only a removed reason held
 * ({@link tickRowsHeldByRemovedReasons}), so it publishes them (or ends them with a reason that stays). A second delivery of the retry
 * finds its own run among them and makes no second one. (Automatic runs are never `draft`: that status was the old console screens'.)
 *
 * Side effects: none (reads only, no lock).
 *
 * @param db the database or a transaction
 * @param reasons the result reasons to look for
 * @returns the service ids, in ascending order (the caller keeps the live, active ones)
 */
export async function servicesLastLeftOutFor(db: DbExecutor, reasons: readonly string[]): Promise<number[]> {
  if (reasons.length === 0) return [];
  // The reasons are a closed list of letters and underscores, so the array literal needs no escaping (as `skipLeftOutItems`).
  const wanted = `{${reasons.join(',')}}`;
  const result = await db.execute<{ service_id: string }>(sql`
    select latest.service_id from (
      select distinct on (i.service_id) i.service_id, i.result_reason
      from ${items} i
      join ${runs} r on r.id = i.run_id and r.auto
      where i.result is not null
      order by i.service_id, coalesce(i.finished_at, i.updated_at) desc, i.id desc
    ) latest
    where latest.result_reason = any(${wanted}::text[])
      and not exists (select 1 from ${serviceListings} l where l.service_id = latest.service_id)
      and not exists (
        select 1 from ${items} p join ${runs} pr on pr.id = p.run_id
        where p.service_id = latest.service_id and p.result is null and pr.auto
          and pr.status in ('preparing', 'queued', 'running'))
      and not exists (
        select 1 from ${runs} pr
        where pr.auto and pr.status = 'preparing' and pr.scope -> 'serviceIds' @> to_jsonb(latest.service_id))
    order by latest.service_id`);
  return result.rows.map((row) => Number(row.service_id));
}

/**
 * Keeps, among some services, those that have no listing and that no automatic run is working on.
 *
 * Why: decision 086: a staff change to an active service that has no shop page tries the shop again. A service with a listing is left
 * to its listing's own switch; one that a live automatic run holds (a row without a result in a `preparing`, `queued` or `running` run,
 * or the service in the scope of a `preparing` run) is left to that run, as {@link servicesLastLeftOutFor} leaves it, so a service is
 * never put in two live automatic runs at once. Each service is judged under a transaction advisory lock of its own, taken in id order:
 * not every caller holds the service row for itself (a code import shares it), and two changes at the same moment must not both find
 * the service idle; the second waits for the first to commit and then finds its run.
 *
 * Side effects: one transaction advisory lock per service, held until the end of the caller's transaction.
 *
 * @param db the caller's transaction
 * @param serviceIds the services
 * @returns the ids that qualify, in ascending order (the caller keeps the live, active ones)
 */
export async function servicesOffShopAndIdle(db: DbExecutor, serviceIds: readonly number[]): Promise<number[]> {
  const ids = [...new Set(serviceIds)].sort((a, b) => a - b);
  const waiting: number[] = [];
  for (const serviceId of ids) {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`storefront:shop_again:${serviceId}`}, 0))`);
    const result = await db.execute<{ busy: boolean }>(sql`
      select (
        exists (select 1 from ${serviceListings} l where l.service_id = ${serviceId})
        or exists (
          select 1 from ${items} p join ${runs} pr on pr.id = p.run_id
          where p.service_id = ${serviceId} and p.result is null and pr.auto
            and pr.status in ('preparing', 'queued', 'running'))
        or exists (
          select 1 from ${runs} pr
          where pr.auto and pr.status = 'preparing' and pr.scope -> 'serviceIds' @> to_jsonb(${serviceId}::bigint))
      ) as busy`);
    if (result.rows[0]?.busy !== true) waiting.push(serviceId);
  }
  return waiting;
}

/**
 * Ticks the rows of an automatic run that only a reason decision 085 removed keeps off the shop, so the apply publishes them.
 *
 * Why: decision 085 (review): an automatic run the old code prepared may still be `queued` or `running` when the new code applies it. Its
 * rows that a naming hold (`review`, one of `REVIEW_FLAGS`) or the title blocks `title_missing` and `title_too_long` left unticked would
 * end `skipped` with a removed reason after the one-time retry has run, and nothing would try them again. They are ticked instead and go
 * through the publisher like any row, which judges the service again under its lock (the facts, the price, the address; an empty title falls
 * back to the service's name). A row is taken when the reason it would end with ({@link skipLeftOutItems}'s `leftOutReason`) is one of
 * `REMOVED_HOLD_REASONS`; rows of runs staff made by hand (`auto` false) and rows staff unticked (`left_out`) stay as they are. The row
 * becomes what the new preparation would have written: `ready`, no blocking reason, ticked (a `blocked` row cannot be ticked,
 * `listing_publish_items_included_check`); its flags stay as information. New rows never match (the new preparation ticks every row no
 * kept reason blocks), so a second claim repeats this harmlessly.
 *
 * Side effects: updates `listing_publish_items` (`state`, `blocked_reason`, `included`).
 *
 * @param tx the transaction, holding the run row ({@link holdApply})
 * @param runId the run
 * @returns how many rows it ticked
 */
export async function tickRowsHeldByRemovedReasons(tx: DbExecutor, runId: number): Promise<number> {
  // Closed lists of letters, digits and underscores, so the array literals need no escaping (as `skipLeftOutItems`).
  const reviewFlags = `{${REVIEW_FLAGS.join(',')}}`;
  const removed = `{${REMOVED_HOLD_REASONS.join(',')}}`;
  const firstReviewFlag = sql`(select h.flag from unnest(${reviewFlags}::text[]) with ordinality as h(flag, at)
    where h.flag = any(${items.flags}) order by h.at limit 1)`;
  const rows = await tx
    .update(items)
    .set({ state: 'ready', blockedReason: null, included: true })
    .where(
      and(
        eq(items.runId, runId),
        isNull(items.result),
        eq(items.included, false),
        sql`exists (select 1 from ${runs} r where r.id = ${runId} and r.auto)`,
        sql`coalesce(${items.blockedReason}, ${firstReviewFlag}, 'left_out') = any(${removed}::text[])`,
      ),
    )
    .returning({ id: items.id });
  return rows.length;
}

/**
 * Gives every row that is left out its result: `skipped`, with its blocking reason, else (a row of a run prepared before decision 085)
 * the first flag that held it.
 *
 * Why: plan 31 section 6.2 step 2 and decision 083 ("publish what you can and let the owner fix the error"): a row that is not ticked is
 * not tried, and it ends with a result and a reason, which the service's `publishFailure` shows. The reason is `leftOutReason` of the
 * domain in SQL: the blocking reason, else the first of `REVIEW_FLAGS` the row holds, else `left_out` (a row of an older run that staff
 * unticked). Rows that already have a result keep it, so a second claim repeats this harmlessly.
 *
 * Side effects: updates `listing_publish_items`.
 *
 * @param tx the transaction, holding the run row ({@link holdApply})
 * @param runId the run
 * @param now the clock's time (`finished_at`)
 * @returns how many rows it marked
 */
export async function skipLeftOutItems(tx: DbExecutor, runId: number, now: Date): Promise<number> {
  // The flags are a closed list of letters, digits and underscores, so the array literal needs no escaping.
  const reviewFlags = `{${REVIEW_FLAGS.join(',')}}`;
  const firstReviewFlag = sql`(select h.flag from unnest(${reviewFlags}::text[]) with ordinality as h(flag, at)
    where h.flag = any(${items.flags}) order by h.at limit 1)`;
  const rows = await tx
    .update(items)
    .set({
      result: 'skipped',
      resultReason: sql`coalesce(${items.blockedReason}, ${firstReviewFlag}, 'left_out')`,
      finishedAt: now,
    })
    .where(and(eq(items.runId, runId), isNull(items.result), eq(items.included, false)))
    .returning({ id: items.id });
  return rows.length;
}

/**
 * Reads the next rows of a run that have no result.
 *
 * Why: plan 31 section 6.2 step 3: the work list comes from the rows, so a resume continues with what is left. The list decides
 * nothing: each row is re-read under its lock. The cursor means a row that ended without a result (the worker then stops) is never
 * taken twice by one attempt.
 *
 * @param db the database
 * @param runId the run
 * @param afterId the last row this worker handled, or 0
 * @param limit the size of a chunk
 * @returns the rows in id order
 */
export function pendingItems(db: DbExecutor, runId: number, afterId: number, limit: number): Promise<PendingItem[]> {
  return db
    .select({ id: items.id, serviceId: items.serviceId })
    .from(items)
    .where(and(eq(items.runId, runId), isNull(items.result), gt(items.id, afterId)))
    .orderBy(asc(items.id))
    .limit(limit);
}

/**
 * Locks a row of a run that still has no result.
 *
 * Why: plan 31 section 6.2, step 3 of the row transaction: a row that has a result already (a second delivery) is left alone, and its
 * transaction writes nothing.
 *
 * Side effects: a row lock until the end of the transaction.
 *
 * @param tx the row's transaction, holding the service row and the run row
 * @param runId the run
 * @param itemId the row
 * @returns the row, or `undefined` when it has a result or is gone
 */
export async function lockPendingItem(
  tx: DbExecutor,
  runId: number,
  itemId: number,
): Promise<ListingPublishItem | undefined> {
  const [row] = await tx
    .select()
    .from(items)
    .where(and(eq(items.id, itemId), eq(items.runId, runId), isNull(items.result)))
    .for('update');
  return row;
}

/**
 * Writes what a row ended as, unless it has a result already.
 *
 * Why: plan 31 sections 6.2 and 6.5: this is the only place an outcome is written, and a `published` result is never overwritten.
 *
 * Side effects: updates the row.
 *
 * @param tx the transaction, holding the run row
 * @param itemId the row
 * @param outcome the result
 * @param now the clock's time (`finished_at`)
 * @returns false when the row had a result
 */
export async function writeItemResult(
  tx: DbExecutor,
  itemId: number,
  outcome: ItemResult,
  now: Date,
): Promise<boolean> {
  const rows = await tx
    .update(items)
    .set({
      result: outcome.result,
      resultReason: outcome.reason,
      resultDetail: outcome.detail,
      listingId: outcome.listingId,
      publishedPrice: outcome.publishedPrice,
      finishedAt: now,
    })
    .where(and(eq(items.id, itemId), isNull(items.result)))
    .returning({ id: items.id });
  return rows.length > 0;
}

/**
 * Counts the rows of a run by their result.
 *
 * Why: plan 31 sections 5.2 and 6.2: the counters of a close and of a cancel come from the rows, never from what one worker remembers,
 * so they stay true across attempts.
 *
 * @param db the database or the caller's transaction
 * @param runId the run
 * @returns the counts
 */
export async function countItemResults(db: DbExecutor, runId: number): Promise<ItemResultCounts> {
  const [row] = await db
    .select({
      published: sql<number>`(count(*) filter (where ${items.result} = 'published'))::int`,
      skipped: sql<number>`(count(*) filter (where ${items.result} = 'skipped'))::int`,
      refused: sql<number>`(count(*) filter (where ${items.result} = 'refused'))::int`,
      pending: sql<number>`(count(*) filter (where ${items.result} is null))::int`,
    })
    .from(items)
    .where(eq(items.runId, runId));
  return row!;
}

/**
 * Locks a run row for the lost-work reconcile (decision 055).
 *
 * Why: plan 31 section 6.5: every row transaction of a worker holds this row `FOR SHARE`, so the lock waits for the row in flight, and the
 * reconcile judges the run's wait again under it before it asks for a job.
 *
 * Side effects: a row lock until the end of the transaction.
 *
 * @param tx the reconcile's transaction
 * @param runId the run
 * @returns the run, or `undefined` when it does not exist
 */
export async function lockRun(tx: DbExecutor, runId: number): Promise<ListingPublishRun | undefined> {
  const [row] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
  return row;
}

/**
 * Lists the runs that wait for a job: a preparation nobody claimed, an apply that is queued, and an automatic preparation or apply whose
 * worker stopped (claimed, with no heartbeat since `staleBefore`).
 *
 * Why: decisions 055 and 083: the lost-work reconcile asks again for the job of a run whose job was lost, and takes up an automatic run
 * whose worker died (no route resumes a run any more); every job claims with a guarded update, so a second job of the same run does
 * nothing. A run staff made by hand on the old screens is never taken up: nobody asked for it again (migration `_shop_cost_prices` also
 * cancelled every one of them that was unfinished).
 *
 * @param db the database or a transaction
 * @param limit the most runs returned
 * @param staleBefore a claimed run whose heartbeat is older than this has no worker
 * @returns the runs, by id
 */
export async function runsAwaitingJobs(db: DbExecutor, limit: number, staleBefore: Date): Promise<ListingPublishRun[]> {
  const stale = staleSince(staleBefore);
  return db
    .select()
    .from(runs)
    .where(
      sql`(${runs.status} = 'preparing' and (${runs.prepareClaimedAt} is null or (${runs.auto} and ${stale})))
        or ${runs.status} = 'queued' or (${runs.status} = 'running' and ${runs.auto} and ${stale})`,
    )
    .orderBy(asc(runs.id))
    .limit(limit);
}

/**
 * Takes up a preparation whose worker stopped: the claim is cleared and the rows it wrote are deleted, so the next job prepares the run
 * from its scope again.
 *
 * Why: decision 083: no route prepares a run again, so the lost-work reconcile does it; guarded on a claimed automatic `preparing` run
 * with no heartbeat since `staleBefore`, so a live worker (whose heartbeat moves after every page) is never taken over and a run staff
 * made by hand never resumes. A worker that only slept that long may still insert a page of rows; the next preparation writes every row
 * of the run again, and the old worker's beat and close are guarded on its own claim, so it stops at its next step.
 *
 * Side effects: updates the run; deletes its `listing_publish_items`.
 *
 * @param tx the reconcile's transaction, holding the run row ({@link lockRun})
 * @param runId the run
 * @param staleBefore the heartbeat a stopped worker left is older than this
 * @returns false when the run is not a stalled preparation
 */
export async function releaseStalledPrepare(tx: DbExecutor, runId: number, staleBefore: Date): Promise<boolean> {
  const rows = await tx
    .update(runs)
    .set({ prepareClaimedAt: null })
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.status, 'preparing'),
        eq(runs.auto, true),
        isNotNull(runs.prepareClaimedAt),
        staleSince(staleBefore),
      ),
    )
    .returning({ id: runs.id });
  if (rows.length === 0) return false;
  await tx.delete(items).where(eq(items.runId, runId));
  return true;
}

/**
 * Takes up an apply whose worker stopped: the run goes back to `queued`, so the next job claims it with the next `attempt`.
 *
 * Why: decision 083: no route resumes a run any more, so the lost-work reconcile does it; guarded on an automatic `running` run with no
 * heartbeat since `staleBefore` (a run staff made by hand never resumes). The rows with a result keep it (a row `refused: failed` included: it ended with its reason); the rest are
 * published by the next worker. A worker that only slept fails its own guard at its next row, because the claim raises `attempt`.
 *
 * Side effects: updates the run.
 *
 * @param tx the reconcile's transaction, holding the run row ({@link lockRun})
 * @param runId the run
 * @param staleBefore the heartbeat a stopped worker left is older than this
 * @returns false when the run is not a stalled apply
 */
export async function requeueStalledApply(tx: DbExecutor, runId: number, staleBefore: Date): Promise<boolean> {
  const rows = await tx
    .update(runs)
    .set({ status: 'queued' })
    .where(and(eq(runs.id, runId), eq(runs.status, 'running'), eq(runs.auto, true), staleSince(staleBefore)))
    .returning({ id: runs.id });
  return rows.length > 0;
}

/**
 * Inserts a run.
 *
 * Why: decision 083: an import that created active services, and a service switched on, hand their services to an automatic run,
 * inserted with its outbox event in the caller's transaction (one run per call). The Quick add hand-over inserts its own with a conflict
 * target of its own ({@link insertQuickAddRun}).
 *
 * Side effects: inserts a `listing_publish_runs` row.
 *
 * @param db the caller's transaction
 * @param values the run (`status` `preparing`)
 * @returns the new run
 */
export async function insertRun(db: DbExecutor, values: NewListingPublishRun): Promise<ListingPublishRun> {
  const [row] = await db.insert(runs).values(values).returning();
  return row!;
}

/**
 * Inserts the run of a Quick add hand-over, unless the Quick add run already has one.
 *
 * Why: plan 31 section 6.3: one publish run per Quick add run. `listing_publish_runs_source_run_uq` is a partial unique index, so the
 * conflict target repeats its predicate (without it Postgres refuses the statement). A second delivery of the job finds the run and gets
 * nothing back.
 *
 * Side effects: inserts a `listing_publish_runs` row, or nothing.
 *
 * @param db the database or a transaction
 * @param values the run (`status` `preparing`, `source` `quick_add`, `source_run_id` set)
 * @returns the new run, or `undefined` when the Quick add run already has its publish run
 */
export async function insertQuickAddRun(
  db: DbExecutor,
  values: NewListingPublishRun & { readonly sourceRunId: number },
): Promise<ListingPublishRun | undefined> {
  const [row] = await db
    .insert(runs)
    .values(values)
    .onConflictDoNothing({ target: runs.sourceRunId, where: isNotNull(runs.sourceRunId) })
    .returning();
  return row;
}

/**
 * Claims a run that is waiting to be prepared.
 *
 * Why: plan 31 section 6.1 step 1: the claim makes the job idempotent. A second delivery finds no row. The queue `imports` has one
 * attempt and no stalled re-run, so a worker that died leaves the claim set and the run stays `preparing`.
 *
 * Side effects: updates the run.
 *
 * @param db the database
 * @param runId the run
 * @param now the clock's time (the claim and the heartbeat)
 * @returns the claimed run, or `undefined` when it is not `preparing` or was claimed already
 */
export async function claimPrepare(db: DbExecutor, runId: number, now: Date): Promise<ListingPublishRun | undefined> {
  const [row] = await db
    .update(runs)
    .set({ prepareClaimedAt: now, heartbeatAt: now })
    .where(and(eq(runs.id, runId), eq(runs.status, 'preparing'), isNull(runs.prepareClaimedAt)))
    .returning();
  return row;
}

/**
 * Moves the heartbeat of a run that this worker prepares.
 *
 * Why: plan 31 section 6.1 step 5: after every batch and page; guarded on `preparing` and on this worker's claim, so no row means the
 * run moved on (closed, or taken up by the lost-work reconcile and claimed by another worker, decision 083) and the worker stops.
 *
 * Side effects: updates the run.
 *
 * @param db the database
 * @param worker the run and the claim time of this worker
 * @param now the clock's time
 * @returns false when the preparation is no longer this worker's
 */
export async function beatPrepare(db: DbExecutor, worker: PrepareWorker, now: Date): Promise<boolean> {
  const rows = await db.update(runs).set({ heartbeatAt: now }).where(isPrepareOf(worker)).returning({ id: runs.id });
  return rows.length > 0;
}

/**
 * Inserts the rows of a draft, `ON CONFLICT DO NOTHING`.
 *
 * Why: plan 31 section 6.1 step 3: the rows are inserted in batches before they are evaluated. A repeat of the same batch (a second
 * delivery that got past the claim) changes nothing.
 *
 * Side effects: inserts `listing_publish_items` rows.
 *
 * @param db the database or a transaction
 * @param rows the rows (`run_id`, `service_id`)
 */
export async function insertDraftItems(db: DbExecutor, rows: readonly NewListingPublishItem[]): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(items)
    .values([...rows])
    .onConflictDoNothing({ target: [items.runId, items.serviceId] });
}

/**
 * Deletes the rows of services that vanished while the draft was prepared.
 *
 * Why: plan 31 section 6.1: a run holds live services; a service archived between the insert of its row and its evaluation has no
 * facts to judge.
 *
 * Side effects: deletes `listing_publish_items` rows.
 *
 * @param db the database or a transaction
 * @param runId the run
 * @param serviceIds the services to drop from the draft
 */
export async function deleteDraftItems(db: DbExecutor, runId: number, serviceIds: readonly number[]): Promise<void> {
  if (serviceIds.length === 0) return;
  await db.delete(items).where(and(eq(items.runId, runId), inArray(items.serviceId, [...serviceIds])));
}

/**
 * Writes the detection and the evaluation of a page of rows, in one statement.
 *
 * Why: plan 31 section 6.1 step 5: one `UPDATE ... FROM (VALUES ...)` per page writes the detection, the evaluation and the tick of every
 * row of the page. The price columns of the staff edits (`price_mode`, `price_override`, `replaces_price`, `rule_id`, `rule_price`)
 * keep their defaults: decision 083 retired them. The flags are a text array built from the closed list `PUBLISH_FLAGS` (letters, digits
 * and underscores), so the literal needs no escaping.
 *
 * Side effects: updates `listing_publish_items`.
 *
 * @param db the database or a transaction
 * @param runId the run
 * @param rows the evaluated rows of a page (at most a few hundred)
 * @param now the clock's time (`evaluated_at`)
 */
export async function writeDraftRows(
  db: DbExecutor,
  runId: number,
  rows: readonly DraftRow[],
  now: Date,
): Promise<void> {
  if (rows.length === 0) return;
  const values = sql.join(
    rows.map(
      (row) =>
        sql`(${row.serviceId}::bigint, ${JSON.stringify(row.detected)}::jsonb, ${row.title}::text, ${row.slug}::text, ${row.slugSource}::text, ${row.brand}::text, ${row.carrier}::text, ${row.country}::text, ${row.existingPrice}::numeric, ${row.cost}::numeric, ${row.floorPrice}::numeric, ${row.state}::text, ${row.blockedReason}::text, ${`{${row.flags.join(',')}}`}::text[], ${row.included}::boolean)`,
    ),
    sql`, `,
  );
  await db.execute(sql`
    update ${items} as target
    set detected = changed.detected, title = changed.title, slug = changed.slug, slug_source = changed.slug_source,
        brand = changed.brand, carrier = changed.carrier, country = changed.country, existing_price = changed.existing_price,
        cost = changed.cost, floor_price = changed.floor_price, state = changed.state, blocked_reason = changed.blocked_reason,
        flags = changed.flags, included = changed.included, evaluated_at = ${now.toISOString()}::timestamptz,
        updated_at = ${now.toISOString()}::timestamptz
    from (values ${values}) as changed(service_id, detected, title, slug, slug_source, brand, carrier, country, existing_price, cost,
        floor_price, state, blocked_reason, flags, included)
    where target.run_id = ${runId} and target.service_id = changed.service_id`);
}

/** What the close of a prepare writes. */
export interface PrepareClosing {
  /** `queued` for an automatic run (every run since decision 083), `draft` for a run of the old console screens. */
  readonly status: Extract<PublishRunStatus, 'draft' | 'queued'>;
  readonly total: number;
  /** A note for staff (a scope cut at the most a run takes), or `null`. */
  readonly error: string | null;
  readonly now: Date;
}

/**
 * Closes the prepare of a run: an automatic run is queued to be published (a run of the old console screens becomes a draft).
 *
 * Why: plan 31 section 6.1 step 6: guarded on `preparing` and on this worker's claim, so a run that moved on meanwhile (or that another
 * worker took up, decision 083) stays as it is and the worker writes nothing else.
 *
 * Side effects: updates the run.
 *
 * @param tx the close's transaction
 * @param worker the run and the claim time of this worker
 * @param closing the status, the total, the note and the clock's time
 * @returns the closed run, or `undefined` when the preparation is no longer this worker's
 */
export async function closePrepare(
  tx: DbExecutor,
  worker: PrepareWorker,
  closing: PrepareClosing,
): Promise<ListingPublishRun | undefined> {
  const [row] = await tx
    .update(runs)
    .set({
      status: closing.status,
      total: closing.total,
      error: closing.error,
      preparedAt: closing.now,
      heartbeatAt: closing.now,
    })
    .where(isPrepareOf(worker))
    .returning();
  return row;
}

/**
 * Closes a run that failed while this worker prepared it.
 *
 * Why: plan 31 section 6.1 step 7: the run reads `failed` with the error; `prepared_at` stays null, so a half-evaluated run is never
 * applied. Guarded on `preparing` and on this worker's claim (decision 083: a worker that only slept never closes a run another worker
 * took up). The caller then gives the rows their result in the same transaction (`failUnfinishedItems`).
 *
 * Side effects: updates the run.
 *
 * @param db the database or the caller's transaction
 * @param worker the run and the claim time of this worker
 * @param error the text the run keeps (at most 500 characters)
 * @param now the clock's time
 * @returns false when the preparation is no longer this worker's
 */
export async function failPrepare(db: DbExecutor, worker: PrepareWorker, error: string, now: Date): Promise<boolean> {
  const rows = await db
    .update(runs)
    .set({ status: 'failed', error, finishedAt: now, heartbeatAt: now })
    .where(isPrepareOf(worker))
    .returning({ id: runs.id });
  return rows.length > 0;
}

/**
 * Ends an automatic run the lost-work reconcile gave up on: `failed`, with the error, from the status it was judged in.
 *
 * Why: decisions 055 and 083: a preparation or an apply whose job was lost three times needs a person; the run is closed so it waits no
 * more, and the caller gives its rows their result in the same transaction, so the services say why they are not on the shop.
 *
 * Side effects: updates the run.
 *
 * @param tx the reconcile's transaction, holding the run row
 * @param runId the run
 * @param from the status the reconcile found (`preparing`, `queued` or `running`)
 * @param error the text the run keeps
 * @param now the clock's time
 * @returns false when the run is no longer automatic and in that status
 */
export async function giveUpRun(
  tx: DbExecutor,
  runId: number,
  from: Extract<PublishRunStatus, 'preparing' | 'queued' | 'running'>,
  error: string,
  now: Date,
): Promise<boolean> {
  const rows = await tx
    .update(runs)
    .set({ status: 'failed', error, finishedAt: now, heartbeatAt: now })
    .where(and(eq(runs.id, runId), eq(runs.status, from), eq(runs.auto, true)))
    .returning({ id: runs.id });
  return rows.length > 0;
}

/**
 * Writes the total and the three counters of a run from its rows.
 *
 * Why: plan 31 section 6.2: the counters come from the rows; a run that ended without its own close (a failed preparation, a run the
 * reconcile gave up on) still says what its rows came to (decision 083).
 *
 * Side effects: updates the run.
 *
 * @param tx the transaction that holds the run row
 * @param runId the run
 * @returns the counts written
 */
export async function writeRunCounts(tx: DbExecutor, runId: number): Promise<ItemResultCounts> {
  const counts = await countItemResults(tx, runId);
  await tx
    .update(runs)
    .set({
      total: counts.published + counts.skipped + counts.refused + counts.pending,
      publishedCount: counts.published,
      skippedCount: counts.skipped,
      refusedCount: counts.refused,
    })
    .where(eq(runs.id, runId));
  return counts;
}

/**
 * Gives every row of a run that has no result the result `skipped` with the reason `failed`.
 *
 * Why: decision 083 ("publish what you can and let the owner fix the error"): a run that failed (its preparation, too many failed rows,
 * an error outside the rows) or that the lost-work reconcile gave up on never tried these services; without a result nothing would tell
 * the owner, so each one ends with a reason the service's `publishFailure` and the attention reason `publish_failed` show. Rows that
 * have a result keep it.
 *
 * Side effects: updates `listing_publish_items`.
 *
 * @param tx the transaction that holds the run row (the run is closed in it)
 * @param runId the run
 * @param now the clock's time (`finished_at`)
 * @returns how many rows it marked
 */
export async function failUnfinishedItems(tx: DbExecutor, runId: number, now: Date): Promise<number> {
  const rows = await tx
    .update(items)
    .set({ result: 'skipped', resultReason: 'failed', resultDetail: RUN_STOPPED_DETAIL, finishedAt: now })
    .where(and(eq(items.runId, runId), isNull(items.result)))
    .returning({ id: items.id });
  return rows.length;
}

/**
 * Inserts the rows of services a run does not take, each with its result already: `skipped` and a reason, `ON CONFLICT DO NOTHING`.
 *
 * Why: decision 083: a run takes at most `MAX_PUBLISH_ITEMS` services; the ones past it are not tried, and still end with a result and a
 * reason (`over_limit`), so their `publishFailure` tells the owner. A repeat of the same insert changes nothing.
 *
 * Side effects: inserts `listing_publish_items` rows.
 *
 * @param db the database or a transaction
 * @param runId the run
 * @param serviceIds the services
 * @param outcome the reason and the detail of their result
 * @param now the clock's time (`finished_at`)
 */
export async function insertSkippedItems(
  db: DbExecutor,
  runId: number,
  serviceIds: readonly number[],
  outcome: { readonly reason: string; readonly detail: string | null },
  now: Date,
): Promise<void> {
  if (serviceIds.length === 0) return;
  await db
    .insert(items)
    .values(
      serviceIds.map((serviceId) => ({
        runId,
        serviceId,
        result: 'skipped' as const,
        resultReason: outcome.reason,
        resultDetail: outcome.detail,
        finishedAt: now,
      })),
    )
    .onConflictDoNothing({ target: [items.runId, items.serviceId] });
}

/**
 * Counts the rows of a run and its ticked rows.
 *
 * Why: plan 31 section 6.1: the close of a prepare writes the total from the rows, and the start audit row counts the ticked ones.
 *
 * @param db the database or a transaction
 * @param runId the run
 * @returns the rows and the ticked rows
 */
export async function countDraftRows(
  db: DbExecutor,
  runId: number,
): Promise<{ readonly total: number; readonly included: number }> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      included: sql<number>`(count(*) filter (where ${items.included}))::int`,
    })
    .from(items)
    .where(eq(items.runId, runId));
  return row!;
}
