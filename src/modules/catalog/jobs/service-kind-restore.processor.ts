// The worker job that moves services back to their supplier's kind (catalog module, queue maintenance, job service_kinds_restore;
// decision 085).
import { Injectable } from '@nestjs/common';
import { type JobProcessor, QueueProcessor } from '../../../infra/queues';
import { type JobRun, JobRunsService } from '../../health';
import type { OutboxJobData } from '../../platform';
import { SERVICE_KINDS_RESTORE_JOB, ServiceKindRestore } from '../application/service-kind-restore';

/**
 * Runs the pass migration 0079 asks for.
 *
 * Why: decision 085: the move needs the application's group lookup, search signal, audit rows and price version, none of which a SQL
 * migration has, so the migration only writes the outbox event and the worker does the work. The pass is idempotent: a moved service is
 * `imei`, so a second delivery or a retry moves only what is left. The job id is the outbox row's (`outbox-<id>`). Recorded in `job_runs`
 * (trigger `event`); 3 attempts with the queue's backoff.
 *
 * Side effects: one `job_runs` row; the writes of {@link ServiceKindRestore}.
 *
 * @see docs/queues.md (maintenance)
 */
@Injectable()
@QueueProcessor('maintenance', SERVICE_KINDS_RESTORE_JOB)
export class ServiceKindRestoreProcessor implements JobProcessor<OutboxJobData, JobRun> {
  constructor(
    private readonly restore: ServiceKindRestore,
    private readonly runs: JobRunsService,
  ) {}

  /**
   * Handles the job.
   *
   * @returns the recorded run
   */
  process(): Promise<JobRun> {
    return this.runs.run({ job: SERVICE_KINDS_RESTORE_JOB, trigger: 'event' }, async () => {
      const outcome = await this.restore.run();
      return { processed: outcome.moved, result: { ...outcome } };
    });
  }
}
