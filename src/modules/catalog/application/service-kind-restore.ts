// ServiceKindRestore: moves the services decision 042 made `server` back to their supplier's kind, `imei` (decision 085): one pass, asked
// for once by migration 0079 through the outbox, run by the worker (job `service_kinds_restore`).
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CLOCK, type Clock } from '../../../common/clock';
import { type DbExecutor, DbService } from '../../../infra/db';
import { AuditService } from '../../platform';
import type { ServiceCategory } from '../db/schema';
import { categoryRuleMove, sameVisibility } from '../domain/kind-restore';
import {
  copyCategoryRules,
  countServicesOfCategory,
  deleteCategoryRow,
  deleteCategoryRules,
  lockCategoryRow,
  lockCategoryRules,
  retargetCategoryRules,
  updateCategoryRow,
} from '../infra/category.repository';
import { serverServicesOfImeiSuppliers } from '../infra/foreign-reads.repository';
import { lockLiveService, moveServicesToCategory } from '../infra/service.repository';
import { CatalogPriceVersion } from './catalog-price-version';
import { CatalogSignals } from './catalog-signals';
import { categoryOfName } from './category-of-name';

/** The outbox event migration 0079 writes once: "move the services back to their supplier's kind". */
export const SERVICE_KINDS_RESTORE_EVENT = 'catalog.service_kinds_restore';

/** The job that event becomes on the `maintenance` queue. */
export const SERVICE_KINDS_RESTORE_JOB = 'service_kinds_restore';

/** The audit phrase of a moved service (`<actor> <action> <entityLabel>`, the system as the actor). */
export const KIND_RESTORED_AUDIT_ACTION = "moved back to its supplier's kind";

/** The audit phrase of a `server` group the pass left as it is, because moving its services would change a merchant price. */
export const KIND_RESTORE_HELD_AUDIT_ACTION = 'left as a server group (pricing rules differ)';

/** What one pass did. */
export interface ServiceKindRestoreResult {
  /** The services it moved from `server` to `imei`. */
  readonly moved: number;
  /** The `imei` groups it made (no `imei` group had the old group's name). */
  readonly groupsMade: number;
  /** The `server` groups it deleted because the move left them with no service row at all. */
  readonly groupsDeleted: number;
  /** The `server` groups it left as they are, because moving their services would change a merchant price (`categoryRuleMove`). */
  readonly groupsHeld: number;
}

/** What the move of one group did. */
interface GroupOutcome {
  readonly moved: number;
  readonly made: boolean;
  readonly deleted: boolean;
  readonly held: boolean;
}

/**
 * What became of the `imei` group's switch and allowed ranks: `made` (a new group with the old one's), `same` (they already agreed),
 * `copied` (the group held no live service, so it took the old one's), `kept` (it holds live services and keeps its own; the audit rows
 * show both).
 */
type VisibilityOutcome = 'made' | 'same' | 'copied' | 'kept';

const NOTHING: GroupOutcome = { moved: 0, made: false, deleted: false, held: false };

/**
 * Moves every live `server` service that decision 042's rule made of an IMEI supplier service back to `imei`.
 *
 * Why: decision 085 (the owner's order: "cancel this rule and move the same type from the supplier"): decision 042 made an IMEI supplier
 * service whose main box is not an IMEI (a serial number, an ECID) a `server` service, at the import and at the supplier sync; since
 * decision 085 a service keeps its supplier's kind, so the services made before are moved back. A service is taken when every one of its
 * supplier links points at a supplier service of type IMEI, one of them describes such a main box, and the service has a main-input field
 * (`serverServicesOfImeiSuppliers`). It goes into the `imei` group of the same name (ignoring case); its fields stay (its main box is its
 * main input, judged by its own field type). The merchants who see it and its merchant prices stay the same where nothing of staff's own
 * is in the way:
 * - The group's switch and allowed ranks: a new `imei` group is made with the old group's; an existing one that holds no live service
 *   (decision 042 may have emptied it, and its switch or ranks may be stale) takes the old group's (an `edited category` audit row); one
 *   that holds live services keeps its own, and the audit row of each moved service records both.
 * - The category pricing rules: the resolver takes the first matching rule across every kind, so the rules of two groups are never
 *   merged on one group (`categoryRuleMove`). When the `imei` group holds no live service and no rule of its own that can apply, the old
 *   group's rules go along: moved onto it when the move leaves the `server` group with no service row at all (live or archived; the group
 *   is then deleted, as a staff delete of an empty group is), copied onto it when the `server` group keeps a service and so its rules.
 *   When no rule can apply on either side, the services just move (switched-off or ended rules of an emptied group go with it, their ids
 *   in the delete's audit row). In every other case a price would change, so the group and its services are left as they are, with an
 *   audit row (`left as a server group (pricing rules differ)`) and a warning in the log: staff move those services by hand.
 *   The retail price rules are not carried: nothing reads them since decision 083 (a retired one goes by the cascade).
 *
 * One transaction per old group. Lock order: the old group `FOR UPDATE` (the order of the group delete and of every path that writes
 * into a group), its services to move `FOR UPDATE` in id order, then the `imei` group `FOR UPDATE` (the move may write its switch, ranks
 * and rules; a staff move takes it `FOR SHARE` and waits), then the old group's rules and the `imei` group's. The services are read again under their locks, so
 * a staff change in between wins. A deadlock with a staff edit fails the job, and the queue's retry finds only what is left: a moved
 * service is `imei` and is never taken again (a repeat finds nothing).
 *
 * Side effects: per group, may insert one `service_categories` row or update the `imei` group's switch and ranks (with a
 * `catalog.category_changed` event and an `edited category` audit row); updates `services` (type and group in one statement); one
 * `catalog.services_changed` event per 50 moved services (reason `service`); one `audit_logs` row per moved service by `system`
 * (`moved back to its supplier's kind`); for an emptied `server` group, a `catalog.category_changed` event, the move of its
 * `pricing_rules` (or the delete of ones that can no longer apply), the delete of its row and a `deleted category` audit row; for a
 * `server` group that keeps a service, copies of its `pricing_rules` on the `imei` group and an `edited category` audit row; for a group
 * left as it is, one audit row and nothing else. The catalog price version
 * moves after each group's commit that moved a service, so a run that fails at a later group, or a process that stops, has already moved
 * it for what it committed.
 *
 * @see docs/decisions/085-supplier-kind-kept-and-no-naming-holds.md (section 1)
 * @see docs/queues.md (maintenance, `service_kinds_restore`)
 */
@Injectable()
export class ServiceKindRestore {
  private readonly logger = new Logger(ServiceKindRestore.name);

  constructor(
    private readonly db: DbService,
    private readonly audit: AuditService,
    private readonly signals: CatalogSignals,
    private readonly priceVersion: CatalogPriceVersion,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Moves the services back, one old group at a time, in group id order.
   *
   * @returns how many services moved and how many groups were made, deleted and left as they are
   * @throws {Error} what a group's transaction threw (a deadlock with a staff edit): the groups before it stay moved, and the queue's
   *   retry takes up what is left
   */
  async run(): Promise<ServiceKindRestoreResult> {
    const byGroup = new Map<number, number[]>();
    for (const found of await serverServicesOfImeiSuppliers(this.db.db)) {
      byGroup.set(found.categoryId, [...(byGroup.get(found.categoryId) ?? []), found.serviceId]);
    }
    let moved = 0;
    let groupsMade = 0;
    let groupsDeleted = 0;
    let groupsHeld = 0;
    for (const categoryId of [...byGroup.keys()].sort((a, b) => a - b)) {
      const outcome = await this.moveGroup(categoryId, byGroup.get(categoryId)!);
      moved += outcome.moved;
      if (outcome.made) groupsMade += 1;
      if (outcome.deleted) groupsDeleted += 1;
      if (outcome.held) groupsHeld += 1;
    }
    if (moved > 0)
      this.logger.log(`Moved ${moved} services back to imei; ${groupsMade} groups made, ${groupsDeleted} deleted.`);
    return { moved, groupsMade, groupsDeleted, groupsHeld };
  }

  /** The services of one old group, in one transaction. */
  private moveGroup(categoryId: number, serviceIds: readonly number[]): Promise<GroupOutcome> {
    return this.db.runInTransaction(async (work): Promise<GroupOutcome> => {
      const { tx } = work;
      const group = await lockCategoryRow(tx, categoryId);
      if (group === undefined || group.type !== 'server') return NOTHING;
      for (const serviceId of [...serviceIds].sort((a, b) => a - b)) await lockLiveService(tx, serviceId);
      // Read again under the locks: a service staff moved, archived or linked elsewhere since the first read is left as it is.
      const still = (await serverServicesOfImeiSuppliers(tx, serviceIds))
        .filter((found) => found.categoryId === categoryId)
        .map((found) => found.serviceId);
      if (still.length === 0) return NOTHING;

      // The imei group of the same name; a new one copies the old one's switch and allowed ranks.
      const target = await categoryOfName(tx, 'imei', group.name, {
        allowedGroupIds: group.allowedGroupIds,
        isActive: group.isActive,
      });
      // FOR UPDATE: the move may write the target's switch, ranks and rules; a staff move into it (FOR SHARE) waits, so its type cannot
      // change under the move either (catalog-13).
      const targetBefore = (await lockCategoryRow(tx, target.id))!;
      // Judged before the move: the services moved now do not count as the target's own.
      const targetLive = target.created ? 0 : (await countServicesOfCategory(tx, target.id)).live;
      // No merchant price may change: the two groups' category rules are weighed before anything moves. A group just made has no rule
      // and no service, so it never conflicts and no group is made for nothing.
      const rules = await lockCategoryRules(tx, categoryId);
      const ruleMove = categoryRuleMove(rules, await lockCategoryRules(tx, target.id), targetLive, this.clock.now());
      if (ruleMove === 'conflict') {
        this.logger.warn(
          `Left the server group ${categoryId} as it is: moving ${still.length} services into the imei group ${target.id} would change a merchant price.`,
        );
        await this.audit.record(tx, {
          action: KIND_RESTORE_HELD_AUDIT_ACTION,
          entityType: 'category',
          entityId: categoryId,
          entityLabel: group.name,
          after: { serviceIds: still, imeiCategoryId: target.id, pricingRuleIds: rules.map((rule) => rule.id) },
        });
        return { ...NOTHING, held: true };
      }
      const moved = await moveServicesToCategory(tx, still, { categoryId: target.id, type: 'imei' });
      if (moved.length === 0) return NOTHING;
      // Merchants see a service's type and group: cached price lists start over once this group's move has committed.
      this.priceVersion.bumpAfterCommit(work);
      const visibility = await this.alignVisibility(tx, group, targetBefore, {
        created: target.created,
        live: targetLive,
      });
      // The search index holds the type's form and the group, as after a staff edit.
      await this.signals.servicesChanged(
        tx,
        moved.map((service) => service.id),
        'service',
      );
      for (const service of moved) {
        await this.audit.record(tx, {
          action: KIND_RESTORED_AUDIT_ACTION,
          entityType: 'service',
          entityId: service.id,
          entityLabel: service.name,
          before: {
            type: 'server',
            categoryId,
            categoryName: group.name,
            categoryIsActive: group.isActive,
            categoryAllowedGroupIds: group.allowedGroupIds,
          },
          after: {
            type: 'imei',
            categoryId: target.id,
            categoryName: visibility.group.name,
            categoryCreated: target.created,
            categoryIsActive: visibility.group.isActive,
            categoryAllowedGroupIds: visibility.group.allowedGroupIds,
            categoryVisibility: visibility.outcome,
          },
        });
      }

      const left = await countServicesOfCategory(tx, categoryId);
      if (left.live + left.archived > 0) {
        // The old group keeps its services and so its rules: the moved services get copies on their imei group.
        if (ruleMove === 'carry') {
          const copiedRuleIds = await copyCategoryRules(tx, categoryId, target.id);
          await this.audit.record(tx, {
            action: 'edited category',
            entityType: 'category',
            entityId: target.id,
            entityLabel: visibility.group.name,
            after: {
              copiedPricingRuleIds: copiedRuleIds,
              copiedFromCategoryId: categoryId,
              reason: KIND_RESTORED_AUDIT_ACTION,
            },
          });
        }
        return { moved: moved.length, made: target.created, deleted: false, held: false };
      }
      // Nothing refers to the emptied group any more (an archived service would): its category rules go to the imei group when they
      // are carried (else none of them can apply any more, and they go with the group), and the group goes, as a staff delete of an
      // empty group does.
      await this.signals.categoryChanged(tx, categoryId);
      const movedRuleIds = ruleMove === 'carry' ? await retargetCategoryRules(tx, categoryId, target.id) : [];
      const droppedRuleIds = await deleteCategoryRules(tx, categoryId);
      await deleteCategoryRow(tx, categoryId);
      await this.audit.record(tx, {
        action: 'deleted category',
        entityType: 'category',
        entityId: categoryId,
        entityLabel: group.name,
        before: {
          name: group.name,
          type: group.type,
          allowedGroupIds: group.allowedGroupIds,
          isActive: group.isActive,
          movedPricingRuleIds: movedRuleIds,
          droppedPricingRuleIds: droppedRuleIds,
          movedServiceIds: moved.map((service) => service.id),
          movedToCategoryId: target.id,
        },
      });
      return { moved: moved.length, made: target.created, deleted: true, held: false };
    });
  }

  /**
   * Gives an existing `imei` group that holds no live service the old group's switch and allowed ranks (audited); leaves one that holds
   * live services, or agrees already, as it is.
   *
   * @returns what became of the target's switch and ranks, and the target as it is afterwards
   */
  private async alignVisibility(
    tx: DbExecutor,
    group: ServiceCategory,
    target: ServiceCategory,
    facts: { readonly created: boolean; readonly live: number },
  ): Promise<{ outcome: VisibilityOutcome; group: ServiceCategory }> {
    if (facts.created) return { outcome: 'made', group: target };
    if (sameVisibility(group, target)) return { outcome: 'same', group: target };
    if (facts.live > 0) return { outcome: 'kept', group: target };
    // A stale imei group (decision 042 emptied it): it takes the old group's switch and ranks, so the moved services' merchants stay.
    const updated = (await updateCategoryRow(tx, target.id, {
      isActive: group.isActive,
      allowedGroupIds: [...group.allowedGroupIds],
    }))!;
    await this.signals.categoryChanged(tx, target.id);
    await this.audit.record(tx, {
      action: 'edited category',
      entityType: 'category',
      entityId: target.id,
      entityLabel: updated.name,
      before: { isActive: target.isActive, allowedGroupIds: target.allowedGroupIds },
      after: {
        isActive: updated.isActive,
        allowedGroupIds: updated.allowedGroupIds,
        copiedFromCategoryId: group.id,
        reason: KIND_RESTORED_AUDIT_ACTION,
      },
    });
    return { outcome: 'copied', group: updated };
  }
}
