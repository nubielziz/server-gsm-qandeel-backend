// ServiceRemoval: the one rule for taking services out of the catalog (RESOLUTIONS catalog-3), shared by the service delete and the group
// delete (decision 082): a service that orders, supplier links, listings, codes, checkout sessions or help articles refer to is archived,
// any other is deleted. A few statements for any number of services, so a group of hundreds goes in one short transaction.
import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../../../common/clock';
import type { DbExecutor } from '../../../infra/db';
import { AuditService } from '../../platform';
import type { Service } from '../db/schema';
import { serviceSnapshot } from '../domain/service-snapshot';
import { referencedServiceIds } from '../infra/foreign-reads.repository';
import {
  archiveServiceRows,
  deactivateRulesOfServices,
  deleteRulesOfServices,
  deleteServiceRows,
} from '../infra/service.repository';
import { CatalogSignals } from './catalog-signals';

/** What a removal did, by service id (each list in id order). */
export interface RemovedServices {
  /** Deleted with their pricing rules; fields, options and prices went by the cascade. */
  readonly deleted: number[];
  /** Kept for their history: disabled, hidden, their service pricing rules switched off. */
  readonly archived: number[];
}

/** The group whose delete removes the services, named in each service's audit row. */
export interface RemovingGroup {
  readonly id: number;
  readonly name: string;
}

/**
 * Archives or deletes services whose rows the caller holds locked.
 *
 * Why: RESOLUTIONS catalog-3 (user decision): a service something refers to keeps its row for the history; any other is deleted. The
 * owner's order of 2026-12-02 (decision 082) made the group delete take its services by the same rule, so the rule lives here once.
 *
 * Side effects: updates or deletes `services` rows; switches off or deletes their `pricing_rules` (scope `service`); deletes the
 * fields, options, group and client prices and follow rows by the cascade; writes one `audit_logs` row per service (`archived
 * service` or `deleted service`); one `catalog.services_changed` outbox event per chunk of ids (reason `service`), which takes the
 * services out of the shop's search. The caller moves the catalog price version after the commit.
 *
 * @see DELETE /admin/services/:id
 * @see DELETE /admin/service-categories/:id
 */
@Injectable()
export class ServiceRemoval {
  constructor(
    private readonly audit: AuditService,
    private readonly signals: CatalogSignals,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Archives the services something refers to and deletes the others.
   *
   * @param tx the transaction that holds every one of the service rows locked `FOR UPDATE` (so nothing can start to refer to them
   *   between the check and the write)
   * @param locked the live services, as read under the lock
   * @param group the group being deleted with them, named in their audit rows; left out when staff delete one service
   * @returns the ids that were deleted and the ids that were archived
   */
  async removeLocked(tx: DbExecutor, locked: readonly Service[], group?: RemovingGroup): Promise<RemovedServices> {
    if (locked.length === 0) return { deleted: [], archived: [] };
    await this.signals.servicesChanged(
      tx,
      locked.map((service) => service.id),
      'service',
    );
    const referenced = await referencedServiceIds(
      tx,
      locked.map((service) => service.id),
    );
    const toArchive = locked.filter((service) => referenced.has(service.id));
    const toDelete = locked.filter((service) => !referenced.has(service.id));
    const archivedIds = toArchive.map((service) => service.id);
    const deletedIds = toDelete.map((service) => service.id);
    const withGroup = group === undefined ? {} : { deletedWithGroup: { id: group.id, name: group.name } };

    const deactivated = await deactivateRulesOfServices(tx, archivedIds);
    const archivedAt = this.clock.now();
    await archiveServiceRows(tx, archivedIds, archivedAt);
    const removedRules = await deleteRulesOfServices(tx, deletedIds);
    await deleteServiceRows(tx, deletedIds);

    for (const service of toArchive) {
      await this.audit.record(tx, {
        action: 'archived service',
        entityType: 'service',
        entityId: service.id,
        entityLabel: service.name,
        before: serviceSnapshot(service),
        after: {
          status: 'disabled',
          archivedAt: archivedAt.toISOString(),
          deactivatedPricingRuleIds: deactivated.get(service.id) ?? [],
          ...withGroup,
        },
      });
    }
    for (const service of toDelete) {
      await this.audit.record(tx, {
        action: 'deleted service',
        entityType: 'service',
        entityId: service.id,
        entityLabel: service.name,
        before: {
          ...serviceSnapshot(service),
          removedPricingRuleIds: removedRules.get(service.id) ?? [],
          ...withGroup,
        },
      });
    }
    return { deleted: deletedIds, archived: archivedIds };
  }
}
