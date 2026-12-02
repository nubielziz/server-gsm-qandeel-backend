// Helpers for the publish run tests (feature 31, plan 31 section 8.3; decision 083): the publisher of a test app, the input of a row
// prepared now (the preview's cost and price as the database holds them), one row published in its own transaction, as the runner does,
// what that transaction wrote, and a run seeded straight into its two tables.
import { asc, eq, sql } from 'drizzle-orm';
import { CLOCK, type Clock } from '@src/common/clock';
import { Money } from '@src/common/money';
import { type Database, type DbExecutor, DbService, type Transaction, schema as s } from '@src/infra/db';
import { RetailPrices } from '@src/modules/catalog';
import { AuditService } from '@src/modules/platform';
import {
  ListingPublisher,
  type PublishInput,
  type PublishOutcome,
} from '@src/modules/storefront/application/listing-publisher';
import type {
  ListingPublishItem,
  NewListingPublishItem,
  NewListingPublishRun,
} from '@src/modules/storefront/db/schema';
import { NAMING_RULES_VERSION } from '@src/modules/storefront/publish/domain/naming';
import type { PriceShown } from '@src/modules/storefront/publish/domain/publish-item';
import { SearchSignals } from '@src/modules/storefront/search/application/search-signals';
import type { TestApp } from './app';

/** The fields of a {@link PublishInput} a test may set; `price` takes any part of the figures of the row's preview. */
export type PublishInputOverrides = Partial<Omit<PublishInput, 'price'>> & { readonly price?: Partial<PriceShown> };

/**
 * The publisher of a test app, built from the app's providers (the publish module of a later slice registers it).
 *
 * @param t the test app
 * @param overrides a stand-in for a collaborator (a test that makes a step after the insert fail)
 * @returns the publisher
 */
export function publisherOf(
  t: TestApp,
  overrides: { readonly retail?: RetailPrices; readonly signals?: SearchSignals } = {},
): ListingPublisher {
  const get = <T>(token: abstract new (...args: never[]) => T): T => t.app.get(token, { strict: false });
  return new ListingPublisher(
    overrides.retail ?? get(RetailPrices),
    get(AuditService),
    overrides.signals ?? get(SearchSignals),
    t.app.get<Clock>(CLOCK, { strict: false }),
  );
}

/**
 * Builds the input of a row prepared now: the preview's cost is the service's effective cost, its existing price the typed shop price.
 *
 * @param t the test app
 * @param serviceId the service
 * @param overrides the fields to set
 * @returns the input
 */
export async function preparedInput(
  t: TestApp,
  serviceId: number,
  overrides: PublishInputOverrides = {},
): Promise<PublishInput> {
  const db = t.app.get(DbService).db;
  const quote = (await t.app.get(RetailPrices).quotes(db, [serviceId])).get(serviceId);
  const [service] = await db
    .select({ effectiveCost: s.services.effectiveCost })
    .from(s.services)
    .where(eq(s.services.id, serviceId));
  const stored = quote?.retailPrice ?? null;
  const { price, ...rest } = overrides;
  return {
    serviceId,
    runId: null,
    requestedBy: null,
    listed: true,
    title: `Published service ${serviceId}`,
    slug: `published-service-${serviceId}`,
    slugSource: 'auto',
    brand: '',
    carrier: '',
    country: '',
    ...rest,
    price: {
      cost: Money.of(service?.effectiveCost ?? '0'),
      existingPrice: stored,
      ...price,
    },
  };
}

/** The rows a transaction wrote to one table: every attempt counts, also one a savepoint rolled back. */
export interface TableWrites {
  readonly inserted: number;
  readonly updated: number;
  readonly deleted: number;
}

/** What a transaction wrote, per table; a table it did not write is absent. */
export type TransactionWrites = Record<string, TableWrites>;

/** The counters of this connection, per table (`pg_stat_xact_user_tables`). */
async function tableCounters(tx: DbExecutor): Promise<Map<string, TableWrites>> {
  const { rows } = await tx.execute<{ relname: string; inserted: number; updated: number; deleted: number }>(sql`
    select relname, n_tup_ins::int as inserted, n_tup_upd::int as updated, n_tup_del::int as deleted
    from pg_stat_xact_user_tables`);
  return new Map(rows.map(({ relname, ...counters }) => [relname, counters]));
}

/** How one row was published: the seam inside its transaction, and the publisher to use. */
export interface PublishOneOptions {
  /** Work to run inside the transaction after the service lock and before the publish (a test seam). */
  readonly inside?: (tx: Transaction) => Promise<void>;
  /** The publisher, when the test built its own with {@link publisherOf}. */
  readonly publisher?: ListingPublisher;
}

/**
 * Publishes one row as {@link publishOne} does and tells what its transaction wrote.
 *
 * Why: plan 31 section 6.2: every refusal is decided before the first write. That is a claim about the order of the steps, which the
 * rows left after the commit cannot prove: a write undone later, or one to a table nobody looked at, leaves no trace there. Postgres
 * counts every row a transaction inserts, updates or deletes, in every table. A connection's counters can still hold its earlier
 * transactions (they are flushed at most once a second), so the figures are the difference from the start of this transaction.
 *
 * @param t the test app
 * @param input the row
 * @param options the seam and the publisher
 * @returns the outcome and the writes of the transaction
 */
export async function publishTraced(
  t: TestApp,
  input: PublishInput,
  options: PublishOneOptions = {},
): Promise<{ outcome: PublishOutcome; writes: TransactionWrites }> {
  const publisher = options.publisher ?? publisherOf(t);
  return t.app.get(DbService).runInTransaction(async ({ tx }) => {
    const before = await tableCounters(tx);
    const service = await publisher.lock(tx, input.serviceId);
    if (options.inside) await options.inside(tx);
    const outcome = await publisher.publishLocked(tx, service, input);
    const writes: TransactionWrites = {};
    for (const [table, now] of await tableCounters(tx)) {
      const was = before.get(table);
      const change = {
        inserted: now.inserted - (was?.inserted ?? 0),
        updated: now.updated - (was?.updated ?? 0),
        deleted: now.deleted - (was?.deleted ?? 0),
      };
      if (change.inserted !== 0 || change.updated !== 0 || change.deleted !== 0) writes[table] = change;
    }
    return { outcome, writes };
  });
}

/**
 * Publishes one row in its own transaction: the service lock, then `publishLocked` (steps 1 and 4-12 of plan 31 section 6.2).
 *
 * @param t the test app
 * @param input the row
 * @param options the seam and the publisher
 * @returns the outcome
 */
export async function publishOne(
  t: TestApp,
  input: PublishInput,
  options: PublishOneOptions = {},
): Promise<PublishOutcome> {
  return (await publishTraced(t, input, options)).outcome;
}

/**
 * Reads the rows a publish could write for a service: its listings and its price rows (decision 083: a publish writes no price).
 *
 * @param db the test database
 * @param serviceId the service
 * @returns the listings and the group price rows
 */
export async function publishTrace(db: Database, serviceId: number) {
  const listings = await db.select().from(s.serviceListings).where(eq(s.serviceListings.serviceId, serviceId));
  const prices = await db.select().from(s.serviceGroupPrices).where(eq(s.serviceGroupPrices.serviceId, serviceId));
  return { listings, prices };
}

/** One row of a seeded run: its service, what its input differs in, and any column of the row itself (its state, tick or result). */
export interface SeedItem {
  readonly serviceId: number;
  readonly input?: PublishInputOverrides;
  readonly row?: Partial<NewListingPublishItem>;
}

/** A seeded run: its id and its rows, in the order they were given. */
export interface SeededRun {
  readonly id: number;
  readonly items: ListingPublishItem[];
}

/**
 * Seeds a run straight into its two tables, as a prepared automatic run holds it: every row `ready` and ticked, with the input of a row
 * prepared now. The tests of the runner need no route (plan 31 section 8.3).
 *
 * @param t the test app
 * @param entries the rows: a service id, or a {@link SeedItem}
 * @param run columns of the run; by default it is `queued`, automatic, prepared now, of the source `console`
 * @returns the run and its rows
 */
export async function seedRun(
  t: TestApp,
  entries: ReadonlyArray<number | SeedItem>,
  run: Partial<NewListingPublishRun> = {},
): Promise<SeededRun> {
  const db = t.app.get(DbService).db;
  const now = t.clock.now();
  const seeds = entries.map((entry): SeedItem => (typeof entry === 'number' ? { serviceId: entry } : entry));
  const [created] = await db
    .insert(s.listingPublishRuns)
    .values({
      status: 'queued',
      source: 'console',
      auto: true,
      scope: { kind: 'services', serviceIds: seeds.map((seed) => seed.serviceId) },
      rulesVersion: NAMING_RULES_VERSION,
      total: seeds.length,
      preparedAt: now,
      heartbeatAt: now,
      ...run,
    })
    .returning({ id: s.listingPublishRuns.id });
  const runId = created!.id;
  const values: NewListingPublishItem[] = [];
  for (const seed of seeds) {
    const input = await preparedInput(t, seed.serviceId, seed.input);
    values.push({
      runId,
      serviceId: seed.serviceId,
      title: input.title,
      slug: input.slug,
      slugSource: input.slugSource,
      brand: input.brand,
      carrier: input.carrier,
      country: input.country,
      existingPrice: input.price.existingPrice?.toWire() ?? null,
      cost: input.price.cost.toWire(),
      state: 'ready',
      included: true,
      evaluatedAt: now,
      ...seed.row,
    });
  }
  if (values.length > 0) await db.insert(s.listingPublishItems).values(values);
  return { id: runId, items: await publishItemsOf(db, runId) };
}

/**
 * Reads the rows of a run.
 *
 * @param db the test database
 * @param runId the run
 * @returns its rows in id order
 */
export function publishItemsOf(db: Database, runId: number): Promise<ListingPublishItem[]> {
  return db
    .select()
    .from(s.listingPublishItems)
    .where(eq(s.listingPublishItems.runId, runId))
    .orderBy(asc(s.listingPublishItems.id));
}
