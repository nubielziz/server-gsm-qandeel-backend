// The bulk publish through the real queues (feature 31, plan 31 section 6): the outbox relay hands `supplier.quick_add_done` to its processor,
// and the job chain goes on by itself to the shop; the event migration 0046 writes reaches the pass over the category names. Real Postgres
// and Redis (a private BullMQ prefix), real workers; the waits are polls for the effect. Migration 0079 (decision 085) reaches the move of
// services back to their supplier's kind and the retry of the removed publish holds the same way.
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { schema as s } from '@src/infra/db';
import { QueueWorkersModule, QueuesService } from '@src/infra/queues';
import { RedisService } from '@src/infra/redis';
import {
  CATEGORY_NAMES_CLEAN_EVENT,
  CategoryNameCleanupModule,
  SERVICE_KINDS_RESTORE_EVENT,
  ServiceKindRestoreModule,
} from '@src/modules/catalog';
import { OutboxRelayModule } from '@src/modules/platform';
import { PUBLISH_HOLDS_RETRY_EVENT, PublishHoldsRetryModule, PublishWorkerModule } from '@src/modules/storefront';
import { QuickAddRunner } from '@src/modules/suppliers';
import { QUICK_ADD_DONE_EVENT } from '@src/modules/suppliers/application/quick-add-outbox';
import { type AdminApi, adminWith } from '../../support/admin-api';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { insertUsd } from '../../support/fixtures';
import { eventually } from '../../support/infra';
import { insertDemoGroups } from '../../support/pricing';
import { deleteBullKeys, testBullPrefix } from '../../support/queues';

setDefaultTimeout(60_000);

const prefix = testBullPrefix();
let t: TestApp;
let db: Awaited<ReturnType<typeof testDb>>['db'];
let staff: AdminApi;

beforeAll(async () => {
  t = await createTestApp({
    imports: [
      QueueWorkersModule,
      OutboxRelayModule,
      PublishWorkerModule,
      CategoryNameCleanupModule,
      ServiceKindRestoreModule,
      PublishHoldsRetryModule,
    ],
    env: { BULL_PREFIX: prefix },
  });
  ({ db } = await testDb());
  await resetDb();
  await clearIdentityCaches(t);
  staff = await adminWith(t, ['suppliers:*', 'catalog:*', 'storefront:*', 'pricing:*'], { name: 'Lina S.' });
  await insertUsd(db);
  await insertDemoGroups(db);
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await deleteBullKeys(t.app.get(RedisService, { strict: false }).queue, prefix);
  await t.close();
  await closeTestDb();
});

describe('the bulk publish through the real queues', () => {
  it('relays the end of a Quick add to its job, and the services reach the shop with no other step', async () => {
    // No shop price rule (decision 083): the services go on the shop at their cost.
    const [supplier] = await db
      .insert(s.suppliers)
      .values({
        name: 'Quick Source',
        driver: 'dhru',
        baseUrl: 'https://supplier.example',
        paramFormat: 'dhru_xml',
      })
      .returning({ id: s.suppliers.id });
    const names = ['Apple iPhone 15 Activation Lock Remove', 'Apple iPhone 16 Activation Lock Remove'];
    await db.insert(s.supplierServices).values(
      names.map((name, index) => ({
        supplierId: supplier!.id,
        remoteId: `r${index}`,
        remoteGroup: 'Apple',
        type: 'IMEI',
        name,
        credit: '10.0000',
        time: '1-2 hours',
      })),
    );
    const start = await staff.post(`/admin/suppliers/${supplier!.id}/quick-add`, {
      scope: 'all',
      publish: { listed: true },
    });
    expect(start.status).toBe(202);

    // The Quick add job itself runs here; its close writes the hand-over event, and everything after it goes through the queues.
    expect(await t.app.get(QuickAddRunner, { strict: false }).run(start.body.id)).toBe('succeeded');
    const [event] = await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, QUICK_ADD_DONE_EVENT));
    expect(event).toMatchObject({ aggregateType: 'supplier_import_runs', aggregateId: start.body.id });

    const run = await eventually(async () => {
      const [row] = await db
        .select()
        .from(s.listingPublishRuns)
        .where(eq(s.listingPublishRuns.sourceRunId, start.body.id));
      return row?.status === 'succeeded' ? row : undefined;
    }, 30_000);
    expect(run).toMatchObject({ source: 'quick_add', auto: true, publishedCount: 2, requestedBy: staff.staffId });
    const listings = await db.select().from(s.serviceListings).orderBy(asc(s.serviceListings.id));
    expect(listings).toHaveLength(2);
    expect(listings.every((listing) => listing.isListed)).toBe(true);
    // The relay delivered the event once, and the job left nothing to do for a second delivery.
    const [relayed] = await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.id, event!.id));
    expect(relayed!.processedAt).not.toBeNull();
    const job = await t.app.get(QueuesService, { strict: false }).queue('imports').getJob(`outbox-${event!.id}`);
    expect(job?.name).toBe('publish_from_quick_add');
  });

  it('runs the pass over the category names from the event migration 0046 writes', async () => {
    await insertCategory(db, { name: 'AT&amp;T Unlock' });
    await insertCategory(db, { name: 'Cerberus Tool \u{2705}', type: 'server' });
    await insertCategory(db, { name: 'Already clean' });
    const migration = readFileSync(join(import.meta.dir, '../../../drizzle/0046_clean_category_names.sql'), 'utf8');

    await db.execute(sql.raw(migration));

    const [event] = await db.select().from(s.outboxEvents).where(eq(s.outboxEvents.type, CATEGORY_NAMES_CLEAN_EVENT));
    expect(event).toMatchObject({ aggregateType: 'service_categories' });
    const names = await eventually(async () => {
      const rows = await db.select({ name: s.serviceCategories.name }).from(s.serviceCategories);
      const found = rows.map((row) => row.name);
      return found.includes('AT&T Unlock') && found.includes('Cerberus Tool') ? found : undefined;
    }, 30_000);
    expect(names).toContain('Already clean');
    expect(names).not.toContain('AT&amp;T Unlock');
    const audits = await db.select().from(s.auditLogs).where(eq(s.auditLogs.action, 'edited category'));
    expect(audits).toHaveLength(2);
    expect(audits.every((row) => row.actorType === 'system')).toBe(true);
  });

  it('runs the two passes of decision 085 from the events migration 0079 writes', async () => {
    const [supplier] = await db
      .insert(s.suppliers)
      .values({ name: 'Kind Source', driver: 'dhru', baseUrl: 'https://supplier.example', paramFormat: 'dhru_xml' })
      .returning({ id: s.suppliers.id });
    const serverGroup = await insertCategory(db, { name: 'Kind Reports', type: 'server' });
    // A service the old rule converted: its IMEI supplier service describes a main box that is not an IMEI, and the service has that box
    // as its main-input field (the move takes nothing else, decision 085).
    const serviceId = await insertService(db, serverGroup, { type: 'server', name: 'Kind report' });
    await db.insert(s.serviceFields).values({
      serviceId,
      key: 'serial_number',
      label: 'Serial Number',
      supplierKey: 'Serial Number',
      required: true,
      isMainInput: true,
      regex: '^.{1,12}$',
    });
    const [remote] = await db
      .insert(s.supplierServices)
      .values({
        supplierId: supplier!.id,
        remoteId: 'k1',
        type: 'IMEI',
        name: 'Kind report',
        credit: '1.0000',
        raw: {
          CUSTOM: {
            allow: '1',
            bulk: '0',
            customname: 'Serial Number',
            custominfo: '',
            customlen: '12',
            maxlength: '12',
          },
        },
      })
      .returning({ id: s.supplierServices.id });
    await db.insert(s.serviceSupplierLinks).values({ serviceId, supplierServiceId: remote!.id, priority: 1 });
    const migration = readFileSync(
      join(import.meta.dir, '../../../drizzle/0079_supplier_kind_and_publish_retry.sql'),
      'utf8',
    );

    for (const statement of migration.split('--> statement-breakpoint')) await db.execute(sql.raw(statement));

    const events = await db
      .select({ type: s.outboxEvents.type })
      .from(s.outboxEvents)
      .where(inArray(s.outboxEvents.type, [SERVICE_KINDS_RESTORE_EVENT, PUBLISH_HOLDS_RETRY_EVENT]));
    expect(events.map((event) => event.type).sort()).toEqual(
      [PUBLISH_HOLDS_RETRY_EVENT, SERVICE_KINDS_RESTORE_EVENT].sort(),
    );
    const moved = await eventually(async () => {
      const [row] = await db.select().from(s.services).where(eq(s.services.id, serviceId));
      return row?.type === 'imei' ? row : undefined;
    }, 30_000);
    expect(moved.categoryId).not.toBe(serverGroup);
    // Both jobs ran once and were recorded; the retry found nothing to hand over here.
    const runs = await eventually(async () => {
      const rows = await db
        .select()
        .from(s.jobRuns)
        .where(inArray(s.jobRuns.job, ['service_kinds_restore', 'publish_holds_retry']));
      return rows.filter((row) => row.status === 'succeeded').length === 2 ? rows : undefined;
    }, 30_000);
    expect(runs.map((row) => [row.job, row.trigger]).sort()).toEqual([
      ['publish_holds_retry', 'event'],
      ['service_kinds_restore', 'event'],
    ]);
  });
});
