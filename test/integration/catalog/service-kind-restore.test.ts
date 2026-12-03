// The one-time move of decision 085: the services decision 042 made `server` (an IMEI supplier service with a main box of its own, and a
// main-input field) go back to their supplier's kind, `imei`, into the `imei` group of the same name, which shows them to the same
// merchants (made with the old group's switch and ranks, or given them when it holds no live service); an emptied `server` group is
// deleted and its category pricing rules go to the `imei` group unless it has its own for the same rank and kind; every move is audited,
// the price version moves for every group that committed, and the pass is idempotent. Real Postgres and Redis.
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { schema as s } from '@src/infra/db';
import { orderedRules } from '@src/modules/catalog/domain/price-resolution';
import {
  CATALOG_SERVICES_CHANGED_EVENT,
  KIND_RESTORED_AUDIT_ACTION,
  KIND_RESTORE_HELD_AUDIT_ACTION,
  SERVICE_KINDS_RESTORE_EVENT,
  SERVICE_KINDS_RESTORE_JOB,
  ServiceKindRestore,
  ServiceKindRestoreModule,
} from '@src/modules/catalog';
import { ServiceKindRestoreProcessor } from '@src/modules/catalog/jobs/service-kind-restore.processor';
import { AuditService, OutboxRouteRegistry } from '@src/modules/platform';
import { type TestApp, createTestApp } from '../../support/app';
import { clearIdentityCaches } from '../../support/auth';
import { insertCategory, insertService } from '../../support/catalog';
import { closeTestDb, resetDb, testDb } from '../../support/db';
import { catalogVersionOf, insertDemoGroups } from '../../support/pricing';
import { insertBareSupplier } from '../../support/suppliers';

setDefaultTimeout(60_000);

let t: TestApp;
let db: Awaited<ReturnType<typeof testDb>>['db'];
let restore: ServiceKindRestore;

beforeAll(async () => {
  t = await createTestApp({ imports: [ServiceKindRestoreModule] });
  ({ db } = await testDb());
  restore = t.app.get(ServiceKindRestore, { strict: false });
});
beforeEach(async () => {
  await resetDb();
  await clearIdentityCaches(t);
});
afterAll(async () => {
  await resetDb();
  await clearIdentityCaches(t);
  await t.close();
  await closeTestDb();
});

let remoteCounter = 0;

/** The supplier's own entry of an IMEI service whose main box asks for a serial number (Dhru Fusion's `CUSTOM`, decision 042). */
const SERIAL_BOX = {
  CUSTOM: {
    allow: '1',
    bulk: '0',
    customname: 'Serial Number',
    custominfo: '',
    customlen: '12',
    maxlength: '12',
    regex: '',
  },
};

/**
 * Links a service to a new supplier service of the supplier's own type (`IMEI`, `SERVER`, ...); an IMEI one describes a serial box unless
 * `raw` says otherwise.
 */
async function linkTo(
  serviceId: number,
  supplierId: number,
  type: string,
  isActive = true,
  raw: Record<string, unknown> = type.trim().toLowerCase() === 'imei' ? SERIAL_BOX : {},
): Promise<void> {
  remoteCounter += 1;
  const [remote] = await db
    .insert(s.supplierServices)
    .values({ supplierId, remoteId: `r${remoteCounter}`, type, name: `Remote ${remoteCounter}`, credit: '2.0000', raw })
    .returning({ id: s.supplierServices.id });
  await db
    .insert(s.serviceSupplierLinks)
    .values({ serviceId, supplierServiceId: remote!.id, priority: remoteCounter, isActive });
}

/** A live `server` service in a server group, with a main box first, as decision 042 made it. */
async function serverService(categoryId: number, name: string): Promise<number> {
  const serviceId = await insertService(db, categoryId, { type: 'server', name });
  await db.insert(s.serviceFields).values({
    serviceId,
    key: 'serial_number',
    label: 'Serial Number',
    supplierKey: 'Serial Number',
    required: true,
    isMainInput: true,
    regex: '^.{1,12}$',
  });
  return serviceId;
}

const serviceOf = async (id: number) => (await db.select().from(s.services).where(eq(s.services.id, id)))[0]!;
const categoryOf = async (id: number) =>
  (await db.select().from(s.serviceCategories).where(eq(s.serviceCategories.id, id)))[0];
const audits = (action: string) =>
  db.select().from(s.auditLogs).where(eq(s.auditLogs.action, action)).orderBy(asc(s.auditLogs.id));
/**
 * The rule that decides a service's merchant price for a rank (`null`: no rank), as the resolver orders the rules; `none` when no rule
 * matches. Told by what it does, not by its id: a copied rule has a new id.
 */
const pricedBy = async (serviceId: number, groupId: number | null = null): Promise<string> => {
  const service = await serviceOf(serviceId);
  const rows = await db.select().from(s.pricingRules);
  const [first] = orderedRules(
    rows.map((row) => ({ ...row, targetName: '' })),
    { id: service.id, categoryId: service.categoryId! },
    groupId,
    new Date(),
  );
  return first === undefined ? 'none' : `${first.scope} ${first.kind} ${first.percent} p${first.priority}`;
};
const rulesOf = (categoryId: number) =>
  db
    .select({
      id: s.pricingRules.id,
      groupId: s.pricingRules.groupId,
      kind: s.pricingRules.kind,
      percent: s.pricingRules.percent,
    })
    .from(s.pricingRules)
    .where(and(eq(s.pricingRules.scope, 'category'), eq(s.pricingRules.targetId, categoryId)))
    .orderBy(asc(s.pricingRules.id));

describe('ServiceKindRestore.run', () => {
  it('moves the server services sold as IMEI back to imei, into an imei group of the same name made with the old switch and ranks', async () => {
    const supplierId = await insertBareSupplier(db);
    await insertDemoGroups(db);
    const [rank] = await db.select({ id: s.clientGroups.id }).from(s.clientGroups).limit(1);
    const oldGroup = await insertCategory(db, {
      name: 'Serial Reports',
      type: 'server',
      isActive: false,
      allowedGroupIds: [rank!.id],
    });
    const first = await serverService(oldGroup, 'Serial report A');
    const second = await serverService(oldGroup, 'Serial report B');
    await linkTo(first, supplierId, 'IMEI');
    await linkTo(second, supplierId, ' imei ');
    // An inactive second link of the same kind does not stop the move.
    await linkTo(second, supplierId, 'IMEI', false);
    const versionBefore = await catalogVersionOf(t);

    expect(await restore.run()).toEqual({ moved: 2, groupsMade: 1, groupsDeleted: 1, groupsHeld: 0 });

    const moved = await serviceOf(first);
    expect(moved.type).toBe('imei');
    expect(await serviceOf(second)).toMatchObject({ type: 'imei', categoryId: moved.categoryId });
    expect(await categoryOf(moved.categoryId!)).toMatchObject({
      name: 'Serial Reports',
      type: 'imei',
      isActive: false,
      allowedGroupIds: [rank!.id],
    });
    // The fields stay: the box is the imei service's main input.
    const fields = await db.select().from(s.serviceFields).where(eq(s.serviceFields.serviceId, first));
    expect(fields.map((field) => [field.key, field.fieldType, field.isMainInput])).toEqual([
      ['serial_number', 'text', true],
    ]);
    // The emptied server group is gone.
    expect(await categoryOf(oldGroup)).toBeUndefined();

    const rows = await audits(KIND_RESTORED_AUDIT_ACTION);
    expect(rows.map((row) => row.entityId)).toEqual([first, second]);
    expect(rows[0]).toMatchObject({
      actorType: 'system',
      entityType: 'service',
      entityLabel: 'Serial report A',
      before: { type: 'server', categoryId: oldGroup, categoryName: 'Serial Reports' },
      after: { type: 'imei', categoryId: moved.categoryId, categoryName: 'Serial Reports', categoryCreated: true },
    });
    const [deleted] = await audits('deleted category');
    expect(deleted).toMatchObject({
      actorType: 'system',
      entityType: 'category',
      entityId: oldGroup,
      entityLabel: 'Serial Reports',
      before: { type: 'server', movedServiceIds: [first, second], movedToCategoryId: moved.categoryId },
    });
    const events = await db
      .select()
      .from(s.outboxEvents)
      .where(eq(s.outboxEvents.type, CATALOG_SERVICES_CHANGED_EVENT));
    expect(events.flatMap((event) => (event.payload as { serviceIds: number[] }).serviceIds)).toEqual([first, second]);
    expect(await catalogVersionOf(t)).not.toBe(versionBefore);
  });

  it('reuses an imei group of the same name in any case, and keeps a server group that still holds a service row', async () => {
    const supplierId = await insertBareSupplier(db);
    const existing = await insertCategory(db, { name: 'unlock tools', type: 'imei' });
    const mixed = await insertCategory(db, { name: 'Unlock Tools', type: 'server' });
    const moving = await serverService(mixed, 'Moving');
    await linkTo(moving, supplierId, 'IMEI');
    // A real server service stays, so its group stays.
    const staying = await insertService(db, mixed, { type: 'server', name: 'Staying' });
    await linkTo(staying, supplierId, 'SERVER');
    // An archived row keeps a group too.
    const archivedOnly = await insertCategory(db, { name: 'Archived Holder', type: 'server' });
    const goner = await serverService(archivedOnly, 'Goner');
    await linkTo(goner, supplierId, 'IMEI');
    await insertService(db, archivedOnly, {
      type: 'server',
      name: 'Old archived',
      status: 'disabled',
      archivedAt: new Date('2026-11-01T00:00:00.000Z'),
    });

    expect(await restore.run()).toEqual({ moved: 2, groupsMade: 1, groupsDeleted: 0, groupsHeld: 0 });

    expect(await serviceOf(moving)).toMatchObject({ type: 'imei', categoryId: existing });
    expect(await serviceOf(staying)).toMatchObject({ type: 'server', categoryId: mixed });
    expect(await categoryOf(mixed)).toBeDefined();
    expect(await categoryOf(archivedOnly)).toBeDefined();
    expect((await serviceOf(goner)).type).toBe('imei');
    expect(await audits('deleted category')).toHaveLength(0);
  });

  it("carries the emptied group's category pricing rules to the imei group it made", async () => {
    const supplierId = await insertBareSupplier(db);
    const oldGroup = await insertCategory(db, { name: 'Ruled Reports', type: 'server' });
    const serviceId = await serverService(oldGroup, 'Ruled');
    await linkTo(serviceId, supplierId, 'IMEI');
    const [rule] = await db
      .insert(s.pricingRules)
      .values({ scope: 'category', targetId: oldGroup, kind: 'discount', percent: '2' })
      .returning({ id: s.pricingRules.id });

    expect(await pricedBy(serviceId)).toBe('category discount 2.0000 p0');

    expect(await restore.run()).toMatchObject({ moved: 1, groupsMade: 1, groupsDeleted: 1, groupsHeld: 0 });

    expect(await pricedBy(serviceId)).toBe('category discount 2.0000 p0');
    const target = (await serviceOf(serviceId)).categoryId!;
    expect(await categoryOf(oldGroup)).toBeUndefined();
    expect(await rulesOf(target)).toEqual([{ id: rule!.id, groupId: null, kind: 'discount', percent: '2.0000' }]);
    const [deleted] = await audits('deleted category');
    expect(deleted!.before).toMatchObject({ movedPricingRuleIds: [rule!.id], droppedPricingRuleIds: [] });
  });

  /** Inserts a category rule and returns its id. */
  const categoryRule = async (
    categoryId: number,
    values: {
      kind: 'discount' | 'margin' | 'promo';
      percent: string;
      priority?: number;
      isActive?: boolean;
      groupId?: number;
    },
  ): Promise<number> =>
    (
      await db
        .insert(s.pricingRules)
        .values({ scope: 'category', targetId: categoryId, ...values })
        .returning({ id: s.pricingRules.id })
    )[0]!.id;

  it("leaves a group as it is when the imei group's own rule would price the moved services", async () => {
    const supplierId = await insertBareSupplier(db);
    const target = await insertCategory(db, { name: 'Ruled Reports', type: 'imei' });
    const oldGroup = await insertCategory(db, { name: 'Ruled Reports', type: 'server' });
    const serviceId = await serverService(oldGroup, 'Ruled');
    await linkTo(serviceId, supplierId, 'IMEI');
    // The imei group's older discount (the same priority, a lower id) would come before the old group's margin for the moved service.
    const own = await categoryRule(target, { kind: 'discount', percent: '1' });
    const old = await categoryRule(oldGroup, { kind: 'margin', percent: '4' });
    const events = (await db.select().from(s.outboxEvents)).length;
    const version = await catalogVersionOf(t);

    expect(await restore.run()).toEqual({ moved: 0, groupsMade: 0, groupsDeleted: 0, groupsHeld: 1 });

    expect(await serviceOf(serviceId)).toMatchObject({ type: 'server', categoryId: oldGroup });
    expect(await pricedBy(serviceId)).toBe('category margin 4.0000 p0');
    expect((await rulesOf(target)).map((rule) => rule.id)).toEqual([own]);
    expect((await rulesOf(oldGroup)).map((rule) => rule.id)).toEqual([old]);
    const [held] = await audits(KIND_RESTORE_HELD_AUDIT_ACTION);
    expect(held).toMatchObject({ actorType: 'system', entityType: 'category', entityId: oldGroup });
    expect(held!.after).toEqual({ serviceIds: [serviceId], imeiCategoryId: target, pricingRuleIds: [old] });
    expect(await audits(KIND_RESTORED_AUDIT_ACTION)).toHaveLength(0);
    expect((await db.select().from(s.outboxEvents)).length).toBe(events);
    expect(await catalogVersionOf(t)).toBe(version);
  });

  it("leaves a group as it is when its rule would price the imei group's own live services", async () => {
    const supplierId = await insertBareSupplier(db);
    const target = await insertCategory(db, { name: 'Apple', type: 'imei' });
    const own = await insertService(db, target, { type: 'imei', name: 'Own live' });
    const oldGroup = await insertCategory(db, { name: 'Apple', type: 'server' });
    const serviceId = await serverService(oldGroup, 'Boxed');
    await linkTo(serviceId, supplierId, 'IMEI');
    await categoryRule(oldGroup, { kind: 'discount', percent: '5' });

    expect(await restore.run()).toEqual({ moved: 0, groupsMade: 0, groupsDeleted: 0, groupsHeld: 1 });

    expect(await serviceOf(serviceId)).toMatchObject({ type: 'server', categoryId: oldGroup });
    expect(await pricedBy(serviceId)).toBe('category discount 5.0000 p0');
    expect(await pricedBy(own)).toBe('none');
    expect(await rulesOf(target)).toEqual([]);
  });

  it('moves into an imei group with live services when no rule can apply on either side, and drops the ended rules of the emptied group', async () => {
    const supplierId = await insertBareSupplier(db);
    const target = await insertCategory(db, { name: 'Apple', type: 'imei' });
    const own = await insertService(db, target, { type: 'imei', name: 'Own live' });
    const oldGroup = await insertCategory(db, { name: 'Apple', type: 'server' });
    const serviceId = await serverService(oldGroup, 'Boxed');
    await linkTo(serviceId, supplierId, 'IMEI');
    const off = await categoryRule(oldGroup, { kind: 'discount', percent: '5', isActive: false });
    const [ended] = await db
      .insert(s.pricingRules)
      .values({
        scope: 'category',
        targetId: oldGroup,
        kind: 'promo',
        percent: '9',
        endsAt: new Date('2026-01-01T00:00:00.000Z'),
      })
      .returning({ id: s.pricingRules.id });

    expect(await restore.run()).toEqual({ moved: 1, groupsMade: 0, groupsDeleted: 1, groupsHeld: 0 });

    expect(await serviceOf(serviceId)).toMatchObject({ type: 'imei', categoryId: target });
    expect(await pricedBy(serviceId)).toBe('none');
    expect(await pricedBy(own)).toBe('none');
    expect(await rulesOf(target)).toEqual([]);
    const [deleted] = await audits('deleted category');
    expect(deleted!.before).toMatchObject({ movedPricingRuleIds: [], droppedPricingRuleIds: [off, ended!.id] });
  });

  it('copies the rules of a server group that keeps a service onto the imei group it made, in their order', async () => {
    const supplierId = await insertBareSupplier(db);
    await insertDemoGroups(db);
    const [rank] = await db.select({ id: s.clientGroups.id }).from(s.clientGroups).limit(1);
    const mixed = await insertCategory(db, { name: 'Mixed Tools', type: 'server' });
    const moving = await serverService(mixed, 'Moving');
    await linkTo(moving, supplierId, 'IMEI');
    const staying = await insertService(db, mixed, { type: 'server', name: 'Staying' });
    await linkTo(staying, supplierId, 'SERVER');
    const margin = await categoryRule(mixed, { kind: 'margin', percent: '10', priority: 5 });
    const discount = await categoryRule(mixed, { kind: 'discount', percent: '5', priority: 5 });
    const forRank = await categoryRule(mixed, { kind: 'promo', percent: '7', priority: 5, groupId: rank!.id });
    const before = [await pricedBy(moving), await pricedBy(moving, rank!.id)];
    expect(before).toEqual(['category margin 10.0000 p5', 'category promo 7.0000 p5']);

    expect(await restore.run()).toEqual({ moved: 1, groupsMade: 1, groupsDeleted: 0, groupsHeld: 0 });

    const target = (await serviceOf(moving)).categoryId!;
    expect(target).not.toBe(mixed);
    expect([await pricedBy(moving), await pricedBy(moving, rank!.id)]).toEqual(before);
    expect([await pricedBy(staying), await pricedBy(staying, rank!.id)]).toEqual(before);
    expect((await rulesOf(mixed)).map((rule) => rule.id)).toEqual([margin, discount, forRank]);
    const copies = await rulesOf(target);
    expect(copies.map((rule) => [rule.kind, rule.groupId, rule.percent])).toEqual([
      ['margin', null, '10.0000'],
      ['discount', null, '5.0000'],
      ['promo', rank!.id, '7.0000'],
    ]);
    const edits = await audits('edited category');
    expect(edits).toHaveLength(1);
    expect(edits[0]!.after).toEqual({
      copiedPricingRuleIds: copies.map((rule) => rule.id),
      copiedFromCategoryId: mixed,
      reason: KIND_RESTORED_AUDIT_ACTION,
    });
  });

  it("gives a stale imei group of the same name that holds no live service the old group's switch and ranks, audited", async () => {
    const supplierId = await insertBareSupplier(db);
    await insertDemoGroups(db);
    const [rank] = await db.select({ id: s.clientGroups.id }).from(s.clientGroups).limit(1);
    // Decision 042 emptied it: on, for every rank, with only an archived service left.
    const stale = await insertCategory(db, {
      name: 'Serial Reports',
      type: 'imei',
      isActive: true,
      allowedGroupIds: [],
    });
    await insertService(db, stale, {
      type: 'imei',
      name: 'Old archived',
      status: 'disabled',
      archivedAt: new Date('2026-11-01T00:00:00.000Z'),
    });
    const oldGroup = await insertCategory(db, {
      name: 'Serial Reports',
      type: 'server',
      isActive: false,
      allowedGroupIds: [rank!.id],
    });
    const serviceId = await serverService(oldGroup, 'Serial report');
    await linkTo(serviceId, supplierId, 'IMEI');

    expect(await restore.run()).toEqual({ moved: 1, groupsMade: 0, groupsDeleted: 1, groupsHeld: 0 });

    expect((await serviceOf(serviceId)).categoryId).toBe(stale);
    expect(await categoryOf(stale)).toMatchObject({ isActive: false, allowedGroupIds: [rank!.id] });
    const [edited] = await audits('edited category');
    expect(edited).toMatchObject({
      actorType: 'system',
      entityType: 'category',
      entityId: stale,
      before: { isActive: true, allowedGroupIds: [] },
      after: { isActive: false, allowedGroupIds: [rank!.id], copiedFromCategoryId: oldGroup },
    });
    const [movedRow] = await audits(KIND_RESTORED_AUDIT_ACTION);
    expect(movedRow!.after).toMatchObject({ categoryVisibility: 'copied', categoryIsActive: false });
  });

  it('keeps an imei group that holds live services as it is, and records the difference on each moved service', async () => {
    const supplierId = await insertBareSupplier(db);
    await insertDemoGroups(db);
    const [rank] = await db.select({ id: s.clientGroups.id }).from(s.clientGroups).limit(1);
    const busy = await insertCategory(db, {
      name: 'Serial Reports',
      type: 'imei',
      isActive: true,
      allowedGroupIds: [],
    });
    await insertService(db, busy, { type: 'imei', name: 'Already here' });
    const oldGroup = await insertCategory(db, {
      name: 'Serial Reports',
      type: 'server',
      isActive: false,
      allowedGroupIds: [rank!.id],
    });
    const serviceId = await serverService(oldGroup, 'Serial report');
    await linkTo(serviceId, supplierId, 'IMEI');

    expect(await restore.run()).toEqual({ moved: 1, groupsMade: 0, groupsDeleted: 1, groupsHeld: 0 });

    expect((await serviceOf(serviceId)).categoryId).toBe(busy);
    expect(await categoryOf(busy)).toMatchObject({ isActive: true, allowedGroupIds: [] });
    expect(await audits('edited category')).toHaveLength(0);
    const [movedRow] = await audits(KIND_RESTORED_AUDIT_ACTION);
    expect(movedRow).toMatchObject({
      before: { categoryIsActive: false, categoryAllowedGroupIds: [rank!.id] },
      after: { categoryId: busy, categoryVisibility: 'kept', categoryIsActive: true, categoryAllowedGroupIds: [] },
    });
  });

  it('moves only what the old rule converted: an IMEI supplier service with a box of its own, and a main-input field', async () => {
    const supplierId = await insertBareSupplier(db);
    const group = await insertCategory(db, { name: 'Not Converted', type: 'server' });
    const noBox = await serverService(group, 'No box');
    await linkTo(noBox, supplierId, 'IMEI', true, { SERVICEID: '1' });
    const boxOff = await serverService(group, 'Box off');
    await linkTo(boxOff, supplierId, 'IMEI', true, { CUSTOM: { allow: '0', customname: 'Serial Number' } });
    const imeiBox = await serverService(group, 'IMEI box');
    await linkTo(imeiBox, supplierId, 'IMEI', true, { CUSTOM: { allow: '1', customname: 'IMEI No.' } });
    const noField = await insertService(db, group, { type: 'server', name: 'No main input' });
    await linkTo(noField, supplierId, 'IMEI');
    // Two IMEI suppliers, one with the box: the rule converted it from that one.
    const oneOfTwo = await serverService(group, 'One of two');
    await linkTo(oneOfTwo, supplierId, 'IMEI', true, {});
    await linkTo(oneOfTwo, supplierId, 'IMEI');

    expect(await restore.run()).toEqual({ moved: 1, groupsMade: 1, groupsDeleted: 0, groupsHeld: 0 });

    expect((await serviceOf(oneOfTwo)).type).toBe('imei');
    for (const id of [noBox, boxOff, imeiBox, noField])
      expect(await serviceOf(id), String(id)).toMatchObject({ type: 'server', categoryId: group });
  });

  it('moves the price version for a group that committed even when a later group fails, and the retry moves the rest', async () => {
    const supplierId = await insertBareSupplier(db);
    const first = await serverService(await insertCategory(db, { name: 'First Group', type: 'server' }), 'First');
    const second = await serverService(await insertCategory(db, { name: 'Second Group', type: 'server' }), 'Second');
    await linkTo(first, supplierId, 'IMEI');
    await linkTo(second, supplierId, 'IMEI');
    const audit = t.app.get(AuditService, { strict: false });
    const record = audit.record.bind(audit);
    // A deadlock with a staff edit in the second group's transaction.
    const failing = spyOn(audit, 'record').mockImplementation((tx, entry) => {
      if (entry.entityLabel === 'Second') return Promise.reject(new Error('deadlock detected'));
      return record(tx, entry);
    });
    const versionBefore = await catalogVersionOf(t);
    try {
      const failed = await restore.run().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failed).toBeInstanceOf(Error);
      expect((failed as Error).message).toBe('deadlock detected');
    } finally {
      failing.mockRestore();
    }

    expect((await serviceOf(first)).type).toBe('imei');
    expect((await serviceOf(second)).type).toBe('server');
    const versionAfterFailure = await catalogVersionOf(t);
    expect(versionAfterFailure).not.toBe(versionBefore);

    expect(await restore.run()).toEqual({ moved: 1, groupsMade: 1, groupsDeleted: 1, groupsHeld: 0 });
    expect((await serviceOf(second)).type).toBe('imei');
    expect(await catalogVersionOf(t)).not.toBe(versionAfterFailure);
  });

  it('leaves a server service with no link, with a link to another type, and an archived one', async () => {
    const supplierId = await insertBareSupplier(db);
    const group = await insertCategory(db, { name: 'Left Alone', type: 'server' });
    const unlinked = await serverService(group, 'No link');
    const mixedChain = await serverService(group, 'Mixed chain');
    await linkTo(mixedChain, supplierId, 'IMEI');
    await linkTo(mixedChain, supplierId, 'SERVER');
    const ownKind = await serverService(group, 'Own kind');
    await linkTo(ownKind, supplierId, 'Server');
    const archived = await insertService(db, group, {
      type: 'server',
      name: 'Archived',
      status: 'disabled',
      archivedAt: new Date('2026-11-01T00:00:00.000Z'),
    });
    await linkTo(archived, supplierId, 'IMEI');
    const versionBefore = await catalogVersionOf(t);

    expect(await restore.run()).toEqual({ moved: 0, groupsMade: 0, groupsDeleted: 0, groupsHeld: 0 });

    const rows = await db
      .select({ id: s.services.id, type: s.services.type, categoryId: s.services.categoryId })
      .from(s.services)
      .where(inArray(s.services.id, [unlinked, mixedChain, ownKind, archived]));
    expect(rows.every((row) => row.type === 'server' && row.categoryId === group)).toBe(true);
    expect(await audits(KIND_RESTORED_AUDIT_ACTION)).toHaveLength(0);
    expect(await catalogVersionOf(t)).toBe(versionBefore);
  });

  it('is idempotent: a second run finds nothing, writes no audit row and no event', async () => {
    const supplierId = await insertBareSupplier(db);
    const group = await insertCategory(db, { name: 'Twice', type: 'server' });
    const serviceId = await serverService(group, 'Twice');
    await linkTo(serviceId, supplierId, 'IMEI');
    expect(await restore.run()).toMatchObject({ moved: 1 });
    const eventsAfterFirst = await db.select().from(s.outboxEvents);

    expect(await restore.run()).toEqual({ moved: 0, groupsMade: 0, groupsDeleted: 0, groupsHeld: 0 });

    expect(await audits(KIND_RESTORED_AUDIT_ACTION)).toHaveLength(1);
    expect(await db.select().from(s.outboxEvents)).toHaveLength(eventsAfterFirst.length);
  });

  it('records its run in job_runs (trigger event) through its processor', async () => {
    const supplierId = await insertBareSupplier(db);
    const serviceId = await serverService(await insertCategory(db, { name: 'Recorded', type: 'server' }), 'Recorded');
    await linkTo(serviceId, supplierId, 'IMEI');

    await t.app.get(ServiceKindRestoreProcessor, { strict: false }).process();

    const [run] = await db.select().from(s.jobRuns).where(eq(s.jobRuns.job, SERVICE_KINDS_RESTORE_JOB));
    expect(run).toMatchObject({
      trigger: 'event',
      status: 'succeeded',
      processed: 1,
      result: { moved: 1, groupsMade: 1, groupsDeleted: 1, groupsHeld: 0 },
    });
  });

  it('is routed to its job, under the event migration 0079 writes once', () => {
    expect(t.app.get(OutboxRouteRegistry, { strict: false }).get(SERVICE_KINDS_RESTORE_EVENT)).toEqual({
      type: SERVICE_KINDS_RESTORE_EVENT,
      queue: 'maintenance',
      jobName: SERVICE_KINDS_RESTORE_JOB,
    });
    const migration = readFileSync(
      join(import.meta.dir, '../../../drizzle/0079_supplier_kind_and_publish_retry.sql'),
      'utf8',
    );
    expect(migration).toContain(`'${SERVICE_KINDS_RESTORE_EVENT}'`);
  });
});
