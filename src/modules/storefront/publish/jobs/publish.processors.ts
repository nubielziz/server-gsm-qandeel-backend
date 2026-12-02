// The worker jobs of a publish run (feature 31, plan 31 sections 6.1, 6.2 and 6.3; decision 083; queue `imports`): `publish_prepare`
// prepares a new run, `publish_apply` publishes a queued run and `publish_from_quick_add` makes and prepares the run of a finished Quick
// add. All three are outbox events, so they carry ids only.
import { Injectable } from '@nestjs/common';
import { type Job, type JobProcessor, QueueProcessor, UnrecoverableError } from '../../../../infra/queues';
import type { OutboxJobData } from '../../../platform';
import { PUBLISH_JOBS } from '../application/publish-outbox';
import { type PublishFromQuickAddOutcome, PublishFromQuickAdd } from '../application/publish-from-quick-add';
import { type PublishPrepareOutcome, PublishPreparer } from '../application/publish-preparer';
import { type PublishRunOutcome, PublishRunner } from '../application/publish-runner';

/** A positive whole number: the shape of an id in a job. */
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The run of an outbox job (its aggregate; for the Quick add hand-over, the Quick add run). */
function runIdOf(job: Job<OutboxJobData, unknown, string>): number {
  const runId = job.data.aggregateId;
  if (!isId(runId)) throw new UnrecoverableError(`The ${job.name} job has no run id.`);
  return runId;
}

/**
 * Prepares a publish run.
 *
 * Why: plan 31 section 6.1 and decision 083: an import or a switch-on inserts an automatic run (`preparing`) and writes the event in one
 * commit; this reads the scope, names and evaluates every service and queues the run's apply. The queue gives it one attempt and never
 * re-runs a stalled job, and the preparer is idempotent: only a run that is `preparing` and unclaimed is taken. The job id is the outbox
 * row's (`outbox-<id>`). Recorded in the run's own tables, not in `job_runs`.
 *
 * @see docs/queues.md (imports)
 */
@Injectable()
@QueueProcessor('imports', PUBLISH_JOBS.prepare)
export class PublishPrepareProcessor implements JobProcessor<OutboxJobData, PublishPrepareOutcome> {
  constructor(private readonly preparer: PublishPreparer) {}

  /**
   * Handles one job.
   *
   * @param job the outbox job (`aggregateId` is the run)
   * @returns how the preparation ended, or `not_preparing` when there was nothing to claim
   * @throws {UnrecoverableError} when the job carries no run id
   */
  process(job: Job<OutboxJobData, PublishPrepareOutcome, string>): Promise<PublishPrepareOutcome> {
    return this.preparer.run(runIdOf(job));
  }
}

/**
 * Runs the apply of a publish run.
 *
 * Why: plan 31 section 6.2: the close of an automatic run's preparation moves it to `queued` and writes the event in one commit; this
 * publishes its ready rows and gives every other row its reason (decision 083). The queue gives it one attempt and never re-runs a stalled job, and the
 * runner is idempotent: only a `queued` run is claimed. The job id is the outbox row's (`outbox-<id>`). Recorded in the run's own
 * tables, not in `job_runs`.
 *
 * @see docs/queues.md (imports)
 */
@Injectable()
@QueueProcessor('imports', PUBLISH_JOBS.apply)
export class PublishApplyProcessor implements JobProcessor<OutboxJobData, PublishRunOutcome> {
  constructor(private readonly runner: PublishRunner) {}

  /**
   * Handles one job.
   *
   * @param job the outbox job (`aggregateId` is the run)
   * @returns how the run ended, or `not_queued` when there was nothing to claim
   * @throws {UnrecoverableError} when the job carries no run id
   */
  process(job: Job<OutboxJobData, PublishRunOutcome, string>): Promise<PublishRunOutcome> {
    return this.runner.run(runIdOf(job));
  }
}

/**
 * Makes and prepares the publish run of a Quick add run that ended.
 *
 * Why: plan 31 section 6.3 and decision 083: the close of a Quick add run that created active services writes `supplier.quick_add_done` in
 * its own transaction; this job makes the one automatic publish run of it and prepares it, and the close of that preparation queues the
 * apply. The queue gives it one attempt and never re-runs a stalled job; a second delivery inserts nothing (one publish run per Quick add
 * run). The job id is the outbox row's (`outbox-<id>`).
 *
 * @see docs/queues.md (imports)
 */
@Injectable()
@QueueProcessor('imports', PUBLISH_JOBS.fromQuickAdd)
export class PublishFromQuickAddProcessor implements JobProcessor<OutboxJobData, PublishFromQuickAddOutcome> {
  constructor(private readonly handOver: PublishFromQuickAdd) {}

  /**
   * Handles one job.
   *
   * @param job the outbox job (`aggregateId` is the Quick add run; the payload has `listed` and `requestedBy`)
   * @returns `exists` when the Quick add run already had its publish run, else how the preparation ended
   * @throws {UnrecoverableError} when the job has no Quick add run id, no target, or a `requestedBy` that is not an id
   */
  process(job: Job<OutboxJobData, PublishFromQuickAddOutcome, string>): Promise<PublishFromQuickAddOutcome> {
    const quickAddRunId = runIdOf(job);
    const { listed, requestedBy } = job.data.payload;
    if (typeof listed !== 'boolean') throw new UnrecoverableError('The publish_from_quick_add job has no target.');
    if (requestedBy !== null && requestedBy !== undefined && !isId(requestedBy)) {
      throw new UnrecoverableError('The publish_from_quick_add job has a bad requestedBy.');
    }
    return this.handOver.run({ quickAddRunId, requestedBy: requestedBy ?? null, listed });
  }
}
