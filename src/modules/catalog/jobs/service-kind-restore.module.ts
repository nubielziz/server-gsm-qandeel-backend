// Nest module of the pass that moves services back to their supplier's kind (catalog module, decision 085). Import it in the worker
// process only (src/worker.module.ts).
import { Module, type OnModuleInit } from '@nestjs/common';
import { JobRunsModule } from '../../health';
import { AuditService, OutboxRouteRegistry } from '../../platform';
import {
  SERVICE_KINDS_RESTORE_EVENT,
  SERVICE_KINDS_RESTORE_JOB,
  ServiceKindRestore,
} from '../application/service-kind-restore';
import { CatalogModule } from '../catalog.module';
import { CatalogPricesModule } from '../catalog-prices.module';
import { ServiceKindRestoreProcessor } from './service-kind-restore.processor';

/**
 * Provides the pass and its processor, and routes the event migration 0079 writes to the `maintenance` queue.
 *
 * Why: decision 085: only the migration writes this event and only the worker's relay reads it, so the route lives here and the API does
 * not load it.
 *
 * Side effects: registers one outbox route at boot.
 *
 * @see docs/queues.md (maintenance, outbox event types)
 */
@Module({
  imports: [CatalogModule, CatalogPricesModule, JobRunsModule],
  // The worker has no global audit module: the module provides the writer itself, as every worker module does.
  providers: [AuditService, ServiceKindRestore, ServiceKindRestoreProcessor],
  exports: [ServiceKindRestore],
})
export class ServiceKindRestoreModule implements OnModuleInit {
  constructor(private readonly routes: OutboxRouteRegistry) {}

  /** Registers the route of the event. */
  onModuleInit(): void {
    this.routes.register({
      type: SERVICE_KINDS_RESTORE_EVENT,
      queue: 'maintenance',
      jobName: SERVICE_KINDS_RESTORE_JOB,
    });
  }
}
