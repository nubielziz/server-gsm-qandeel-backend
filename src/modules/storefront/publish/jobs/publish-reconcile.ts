// PublishReconcilePass: the lost-work pass of publish runs whose preparation or apply job was lost, or whose worker stopped (storefront
// module, decisions 055 and 083).
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { DbService, type DbExecutor } from '../../../../infra/db';
import {
  type LostWorkApplied,
  type LostWorkContext,
  type LostWorkItem,
  type LostWorkPass,
  type LostWorkPlan,
  LostWorkRegistry,
  applyLostWorkItems,
  lostWorkAction,
} from '../../../platform';
import type { ListingPublishRun } from '../../db/schema';
import { PUBLISH_APPLY_EVENT, PUBLISH_PREPARE_EVENT, PublishOutbox } from '../application/publish-outbox';
import { writeScopeRowsInSavepoint } from '../application/publish-scope';
import { MAX_PUBLISH_ITEMS, PUBLISH_STALE_MS, RUN_GIVEN_UP_ERROR, type PublishScope } from '../domain/publish-item';
import {
  failUnfinishedItems,
  giveUpRun,
  lockRun,
  releaseStalledPrepare,
  requeueStalledApply,
  runsAwaitingJobs,
  writeRunCounts,
} from '../infra/publish.repository';

/** Runs one reconcile looks at. */
const RUN_RECONCILE_BATCH = 100;
const AGGREGATE = 'listing_publish_runs';

/** The two waits of a run, each with its event. */
type RunStep = 'prepare' | 'apply';
const STEP_EVENTS: Readonly<Record<RunStep, string>> = {
  prepare: PUBLISH_PREPARE_EVENT,
  apply: PUBLISH_APPLY_EVENT,
};

/** The heartbeat a stopped worker left is older than this. */
const staleBefore = (now: Date): Date => new Date(now.getTime() - PUBLISH_STALE_MS);

/** Whether a claimed run has had no heartbeat for {@link PUBLISH_STALE_MS}: its worker stopped. */
const stalled = (run: ListingPublishRun, now: Date): boolean => run.heartbeatAt.getTime() < staleBefore(now).getTime();

/**
 * Whether a run (as read, or as locked) still waits for the job of a step: a preparation nobody claimed, or an automatic one whose
 * worker stopped; an apply that is queued, or an automatic one whose worker stopped (a run staff made by hand is never taken up).
 */
function waitsFor(run: ListingPublishRun, step: RunStep, now: Date): boolean {
  switch (step) {
    case 'prepare':
      return run.status === 'preparing' && (run.prepareClaimedAt === null || (run.auto && stalled(run, now)));
    case 'apply':
      return run.status === 'queued' || (run.status === 'running' && run.auto && stalled(run, now));
  }
}

/**
 * Asks again for the job of a publish run that waits for one whose job was lost, and takes up a run whose worker stopped.
 *
 * Why: decision 055 and plan 31 section 6: a run waits for a job in two places: a preparation nobody claimed and a queued apply (the run
 * switch went with the staff routes, decision 083; a switch an older run still has queued is not asked for again). Decision 083: no route
 * resumes a run any more, so a preparation or an apply whose worker stopped (claimed, five minutes without a heartbeat) is a wait too:
 * under the run's lock the preparation's claim is cleared and its rows deleted, or the apply goes back to `queued` (the next claim raises
 * `attempt`, and a preparation's writes require its claim, so a worker that only slept writes nothing more); the rows with a result keep
 * it. Only automatic runs are taken up: a run staff made by hand on the old screens never resumes. Each wait is judged by itself; with no
 * live request for 10 minutes the same event is written again (`reconcile: true`), at most three times. Then the run is given up: it
 * closes `failed`, the rows of a preparation's scope it had not written are written, and every row without a result ends
 * `skipped: failed`, so the attention reason `publish_failed` and the service's `publishFailure` tell the owner, who makes those shop
 * pages by hand. Every job claims with a guarded update, so a request that arrives after the run moved on claims nothing.
 *
 * Side effects: `apply` updates `listing_publish_runs` (and deletes the rows of a stopped preparation) and inserts
 * `storefront.publish_*` outbox rows, under the run's lock; a run given up is closed and its `listing_publish_items` are written.
 */
@Injectable()
export class PublishReconcilePass implements LostWorkPass, OnModuleInit {
  readonly kind = 'publish_runs';
  private readonly logger = new Logger(PublishReconcilePass.name);

  constructor(
    private readonly db: DbService,
    private readonly outbox: PublishOutbox,
    private readonly registry: LostWorkRegistry,
  ) {}

  /** Registers the pass with the platform's reconcile. */
  onModuleInit(): void {
    this.registry.register(this);
  }

  /**
   * Finds the waits whose job was lost, or whose worker stopped.
   *
   * @param context the run's time and the reader of outbox requests
   * @returns one item per wait to ask for again; writes nothing
   */
  async plan({ now, requests }: LostWorkContext): Promise<LostWorkPlan> {
    const db = this.db.db;
    const rows = await runsAwaitingJobs(db, RUN_RECONCILE_BATCH, staleBefore(now));
    const items: LostWorkItem[] = [];
    let unknown = 0;
    let exhausted = 0;
    for (const run of rows) {
      for (const step of ['prepare', 'apply'] as const) {
        if (!waitsFor(run, step, now)) continue;
        const info = await requests.inspect(db, STEP_EVENTS[step], AGGREGATE, run.id);
        const action = lostWorkAction({ ...info, now });
        if (action === 'unknown') unknown += 1;
        // An automatic run given up is closed and leaves the list; a run staff made by hand is only left as it is.
        else if (action === 'give_up' && !run.auto) exhausted += 1;
        else if (action === 'request' || action === 'give_up') items.push({ action, id: run.id, data: { step } });
      }
    }
    return { checked: rows.length, unknown, exhausted, items };
  }

  /**
   * Asks again for each planned wait that is still the same under the run's lock, taking up a run whose worker stopped first, or gives
   * the run up.
   *
   * @param plan what {@link PublishReconcilePass.plan} found
   * @param context the run's time and the reader of outbox requests
   * @returns how many waits were asked for again, and how many runs were given up
   * @throws {Error} after every item was tried, when one of them threw
   */
  apply(plan: LostWorkPlan, { now, requests }: LostWorkContext): Promise<LostWorkApplied> {
    return applyLostWorkItems(plan.items, async (item) => {
      const step = item.data?.step;
      if (step !== 'prepare' && step !== 'apply') return 'skipped';
      if (item.action === 'give_up') return (await this.giveUp(item.id, step, now, requests)) ? 'gave_up' : 'skipped';
      const asked = await this.db.runInTransaction(async ({ tx }) => {
        const locked = await lockRun(tx, item.id);
        if (!locked || !waitsFor(locked, step, now)) return false;
        // Under the run's lock: a parallel run (a manual one beside the schedule) that asked first left a live request.
        if ((await requests.inspect(tx, STEP_EVENTS[step], AGGREGATE, item.id)).state !== 'none') return false;
        if (!(await this.takeUp(tx, locked, now))) return false;
        if (step === 'prepare') await this.outbox.prepareRequested(tx, item.id, { reconcile: true });
        else await this.outbox.applyRequested(tx, item.id, { reconcile: true });
        return true;
      });
      return asked ? 'requested' : 'skipped';
    });
  }

  /**
   * Gives up a run whose job was lost three times, re-judged under the run's lock (a request that became live, or a run that moved on,
   * is left alone): the run closes `failed`; for a preparation, the rows of its scope it had not written are written (in a savepoint);
   * every row without a result ends `skipped: failed`; the counters come from the rows. One transaction.
   */
  private giveUp(runId: number, step: RunStep, now: Date, requests: LostWorkContext['requests']): Promise<boolean> {
    return this.db.runInTransaction(async ({ tx }) => {
      const locked = await lockRun(tx, runId);
      if (!locked || !locked.auto || !waitsFor(locked, step, now)) return false;
      if (lostWorkAction({ ...(await requests.inspect(tx, STEP_EVENTS[step], AGGREGATE, runId)), now }) !== 'give_up') {
        return false;
      }
      const from = locked.status as 'preparing' | 'queued' | 'running';
      if (!(await giveUpRun(tx, runId, from, RUN_GIVEN_UP_ERROR, now))) return false;
      if (step === 'prepare') {
        const unwritten = await writeScopeRowsInSavepoint(
          tx,
          runId,
          locked.scope as unknown as PublishScope,
          MAX_PUBLISH_ITEMS,
          now,
        );
        if (unwritten !== undefined) {
          const reason = unwritten instanceof Error ? unwritten.message : 'an unknown error';
          this.logger.error(`Publish run ${runId}: the rows of its scope could not be written: ${reason}`);
        }
      }
      await failUnfinishedItems(tx, runId, now);
      await writeRunCounts(tx, runId);
      return true;
    });
  }

  /** Frees a claimed run whose worker stopped, so the next job claims it; a run nobody claimed needs nothing. */
  private async takeUp(tx: DbExecutor, run: ListingPublishRun, now: Date): Promise<boolean> {
    if (run.status === 'preparing' && run.prepareClaimedAt !== null) {
      return releaseStalledPrepare(tx, run.id, staleBefore(now));
    }
    if (run.status === 'running') return requeueStalledApply(tx, run.id, staleBefore(now));
    return true;
  }
}
