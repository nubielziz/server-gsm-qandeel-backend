// The worker job that retries the publish holds decision 085 removed (storefront module, queue maintenance, job publish_holds_retry).
import { Injectable } from '@nestjs/common';
import { type JobProcessor, QueueProcessor } from '../../../../infra/queues';
import { type JobRun, JobRunsService } from '../../../health';
import type { OutboxJobData } from '../../../platform';
import { PUBLISH_HOLDS_RETRY_JOB, PublishHoldsRetry } from '../application/publish-holds-retry';

/**
 * Runs the retry migration 0079 asks for.
 *
 * Why: decision 085: the services the removed holds kept off the shop get one more automatic run; the reasons and the run are application
 * code a SQL migration does not have, so the migration only writes the outbox event and the worker does the work. Idempotent: a second
 * delivery or a retry finds the run the first one made and makes nothing. The job id is the outbox row's (`outbox-<id>`). Recorded in
 * `job_runs` (trigger `event`); 3 attempts with the queue's backoff.
 *
 * Side effects: one `job_runs` row; the writes of {@link PublishHoldsRetry}.
 *
 * @see docs/queues.md (maintenance)
 */
@Injectable()
@QueueProcessor('maintenance', PUBLISH_HOLDS_RETRY_JOB)
export class PublishHoldsRetryProcessor implements JobProcessor<OutboxJobData, JobRun> {
  constructor(
    private readonly retry: PublishHoldsRetry,
    private readonly runs: JobRunsService,
  ) {}

  /**
   * Handles the job.
   *
   * @returns the recorded run
   */
  process(): Promise<JobRun> {
    return this.runs.run({ job: PUBLISH_HOLDS_RETRY_JOB, trigger: 'event' }, async () => {
      const outcome = await this.retry.run();
      return { processed: outcome.services, result: { services: outcome.services, runId: outcome.runId } };
    });
  }
}
