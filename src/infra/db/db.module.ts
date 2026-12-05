// Global Nest module for Postgres (decision 005): provides DbService and registers the critical `postgres` health check.
// Shared by the API and the worker; migrations never run here (`bun run db:migrate`, decision 027).
import { Global, Inject, Logger, Module, type OnModuleInit, Optional } from '@nestjs/common';
import { CLOCK, type Clock, SystemClock } from '../../common/clock';
import { HealthRegistry, HealthRegistryModule } from '../health';
import { DbService } from './db.service';
import { PostgresHealthIndicator } from './postgres.health';
import { databaseTlsWarning } from './tls';

/**
 * Provides {@link DbService} to every module and registers the Postgres health indicator.
 *
 * Why: every domain module needs the database; GET /health must report Postgres as critical (map "service health check",
 * decision 015). Registering in `onModuleInit` keeps `src/infra` free of imports from the health module (decision 016). The same
 * hook warns when the certificate of the database's authority is close to its end (decision 094): on that day every connection is
 * refused, so the log says it 60 days before.
 */
@Global()
@Module({ imports: [HealthRegistryModule], providers: [DbService], exports: [DbService] })
export class DbModule implements OnModuleInit {
  constructor(
    private readonly db: DbService,
    private readonly registry: HealthRegistry,
    // Optional: a test module that imports only this one has no ClockModule, and the real clock is right for it.
    @Optional() @Inject(CLOCK) private readonly clock: Clock = new SystemClock(),
  ) {}

  /**
   * Registers the `postgres` indicator (the check itself runs only when `/health` is called) and logs one warning when the
   * certificate of the database's authority ends within 60 days.
   */
  onModuleInit(): void {
    this.registry.register(new PostgresHealthIndicator(this.db));
    const ending = this.db.tls === undefined ? undefined : databaseTlsWarning(this.db.tls, this.clock.now());
    if (ending !== undefined) new Logger('Postgres').warn(ending);
  }
}
