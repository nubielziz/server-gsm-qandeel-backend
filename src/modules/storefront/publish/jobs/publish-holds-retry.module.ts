// Nest module of the one-time retry of the removed publish holds (storefront module, decision 085). Import it in the worker process only
// (src/worker.module.ts).
import { Module, type OnModuleInit } from '@nestjs/common';
import { JobRunsModule } from '../../../health';
import { OutboxRouteRegistry } from '../../../platform';
import {
  PUBLISH_HOLDS_RETRY_EVENT,
  PUBLISH_HOLDS_RETRY_JOB,
  PublishHoldsRetry,
} from '../application/publish-holds-retry';
import { PublishEngineModule } from '../publish-engine.module';
import { PublishHoldsRetryProcessor } from './publish-holds-retry.processor';

/**
 * Provides the retry and its processor, and routes the event migration 0079 writes to the `maintenance` queue.
 *
 * Why: decision 085: only the migration writes this event and only the worker's relay reads it, so the route lives here and the API does
 * not load it. The run is made by the publish engine's `AutomaticPublish`.
 *
 * Side effects: registers one outbox route at boot.
 *
 * @see docs/queues.md (maintenance, outbox event types)
 */
@Module({
  imports: [PublishEngineModule, JobRunsModule],
  providers: [PublishHoldsRetry, PublishHoldsRetryProcessor],
  exports: [PublishHoldsRetry],
})
export class PublishHoldsRetryModule implements OnModuleInit {
  constructor(private readonly routes: OutboxRouteRegistry) {}

  /** Registers the route of the event. */
  onModuleInit(): void {
    this.routes.register({ type: PUBLISH_HOLDS_RETRY_EVENT, queue: 'maintenance', jobName: PUBLISH_HOLDS_RETRY_JOB });
  }
}
