// PublishHoldsRetry: the one-time retry of the publish holds decision 085 removed (storefront module): one automatic run of every live,
// active service without a listing whose latest automatic attempt ended with a removed reason. Asked for once by migration 0079 through
// the outbox, run by the worker (job `publish_holds_retry`).
import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DbService } from '../../../../infra/db';
import { activeServiceIdsAmong } from '../../infra/foreign-reads.repository';
import { REMOVED_HOLD_REASONS } from '../domain/publish-item';
import { servicesLastLeftOutFor } from '../infra/publish.repository';
import { AutomaticPublish } from './automatic-publish';

/** The outbox event migration 0079 writes once: "publish again what the removed holds kept off the shop". */
export const PUBLISH_HOLDS_RETRY_EVENT = 'storefront.publish_holds_retry';

/** The job that event becomes on the `maintenance` queue. */
export const PUBLISH_HOLDS_RETRY_JOB = 'publish_holds_retry';

/** The advisory lock key two deliveries of the retry queue behind (one makes the run, the other then finds it). */
const RETRY_LOCK = 'storefront:publish_holds_retry';

/** What one retry did. */
export interface PublishHoldsRetryResult {
  /** The services handed to the run. */
  readonly services: number;
  /** The automatic run made for them, or `null` when there was nothing to retry. */
  readonly runId: number | null;
}

/**
 * Hands the services the removed holds kept off the shop to one automatic publish run.
 *
 * Why: decision 085 (the owner's order: remove every rule that blocks a service): the holds `title_long`, `duplicate_name`,
 * `title_taken`, `quantity_text`, `multi_country` and the blocks `title_missing` and `title_too_long` are gone, so the services whose
 * latest automatic attempt ended with one of them (`REMOVED_HOLD_REASONS`) are tried once more under the new rules. Only live, active
 * services without a listing are taken; nothing else is retried (`left_out` rows of old staff runs stay as they are). The run is the
 * hand-overs' own (`AutomaticPublish.startRun`): `auto`, `listed`, by the system, prepared and applied in the worker, and every row it
 * does not publish ends with its reason.
 *
 * Idempotent: one transaction under a transaction advisory lock; a second delivery finds the services in the `preparing` run the first
 * one made (or, once it ran, their new latest attempt) and makes nothing.
 *
 * Side effects: one `listing_publish_runs` row and one `storefront.publish_prepare` outbox event, or nothing.
 *
 * @see docs/decisions/085-supplier-kind-kept-and-no-naming-holds.md (section 2)
 * @see docs/queues.md (maintenance, `publish_holds_retry`)
 */
@Injectable()
export class PublishHoldsRetry {
  private readonly logger = new Logger(PublishHoldsRetry.name);

  constructor(
    private readonly db: DbService,
    private readonly automatic: AutomaticPublish,
  ) {}

  /**
   * Makes the run.
   *
   * @returns how many services it handed over and the run's id (`null` when none)
   */
  async run(): Promise<PublishHoldsRetryResult> {
    const done = await this.db.runInTransaction(async ({ tx }): Promise<PublishHoldsRetryResult> => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${RETRY_LOCK}, 0))`);
      const held = await servicesLastLeftOutFor(tx, REMOVED_HOLD_REASONS);
      const serviceIds = await activeServiceIdsAmong(tx, held);
      const runId = await this.automatic.startRun(tx, serviceIds, null);
      return { services: runId === null ? 0 : serviceIds.length, runId };
    });
    if (done.runId !== null)
      this.logger.log(`Publish run ${done.runId} retries ${done.services} services held by removed rules.`);
    return done;
  }
}
