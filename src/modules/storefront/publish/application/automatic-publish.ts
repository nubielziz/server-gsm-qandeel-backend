// AutomaticPublish: the storefront's side of the shop hand-over (decision 083, points 4 and 5): services an import created active, or that
// were switched on, go on the shop by themselves. A listing is switched on in the caller's transaction; services without one go into one
// automatic publish run, whose preparation and apply run in the worker through the outbox.
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { CLOCK, type Clock } from '../../../../common/clock';
import type { DbExecutor } from '../../../../infra/db';
import { ShopHandOver, type ShopHandOverChange, type ShopHandOverPort } from '../../../catalog';
import { AuditService } from '../../../platform';
import { switchListing, switchRefusal } from '../../application/listing-writes';
import { lockOf } from '../../domain/listing-rules';
import { activeServiceIdsAmong, findPublishFacts } from '../../infra/foreign-reads.repository';
import { lockListingOfService } from '../../infra/listing.repository';
import { SearchSignals } from '../../search/application/search-signals';
import { NAMING_RULES_VERSION } from '../domain/naming';
import type { PublishScope } from '../domain/publish-item';
import { insertRun, servicesOffShopAndIdle } from '../infra/publish.repository';
import { PublishOutbox } from './publish-outbox';

/** Each id once, in ascending order (the lock order of every multi-service writer). */
const sortedIds = (ids: readonly number[]): number[] => [...new Set(ids)].sort((a, b) => a - b);

/**
 * Takes the services the catalog and the suppliers hand over and puts them on the shop.
 *
 * Why: decision 083 ("load this logic in background and publish group or single services"; one Active switch for merchants and the
 * shop): an import that created active services, and a service switched on, put their services on the shop without a click. Decision
 * 086: so does a staff change to an active service that has no shop page yet (`servicesEdited`). Nothing is
 * fixed automatically: the run publishes the rows that are ready and gives every other row its reason, which the service's
 * `publishFailure` shows. A listing that exists is switched on with the listing route's rule (`switchRefusal`): a listing the lock rule
 * keeps off the shop (B2B only) stays off. The run is `auto` and `listed`, `source` `console` (a staff action in the console), and
 * acts as `system` in the worker; `requested_by` names the staff member.
 *
 * Side effects (inside the caller's transaction): `service_listings` switched on (`listed_at` on the first time), one `audit_logs` row
 * `listed on storefront` per listing and one `storefront.listing_changed` event per 50 of them; one `listing_publish_runs` row
 * (`preparing`, scope `services`) and one `storefront.publish_prepare` event per call that has services without a listing. Registers
 * itself with the catalog's `ShopHandOver` at boot.
 *
 * @see docs/decisions/083-automatic-shop-publish-and-cost-prices.md (points 4 and 5)
 */
@Injectable()
export class AutomaticPublish implements ShopHandOverPort, OnModuleInit {
  constructor(
    private readonly handOver: ShopHandOver,
    private readonly outbox: PublishOutbox,
    private readonly audit: AuditService,
    private readonly signals: SearchSignals,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Registers with the catalog's hand-over. */
  onModuleInit(): void {
    this.handOver.register(this);
  }

  /**
   * Hands the services an import created to one automatic run.
   *
   * Why: decision 083, point 4b: one run per import call, made in the import's transaction, so it is made exactly once for the call.
   *
   * @param tx the import's transaction
   * @param change the services and who imported them
   */
  async servicesAdded(tx: DbExecutor, change: ShopHandOverChange): Promise<void> {
    await this.startRun(tx, sortedIds(change.serviceIds), change.staffId);
  }

  /**
   * Puts services that were switched on back on the shop: a listing that is off is switched on; the services without a listing go
   * into one automatic run.
   *
   * Why: decision 083, points 4c and 5: one Active switch; the listing's own `isListed` stays in the API.
   *
   * @param tx the switch's transaction (it holds each service row lock, so the listing row is locked after it, in the lock order of
   *   every listing writer)
   * @param change the services and who switched them on
   */
  async servicesSwitchedOn(tx: DbExecutor, change: ShopHandOverChange): Promise<void> {
    const switched: number[] = [];
    const unlisted: number[] = [];
    for (const serviceId of sortedIds(change.serviceIds)) {
      const listing = await lockListingOfService(tx, serviceId);
      if (listing === undefined) {
        unlisted.push(serviceId);
        continue;
      }
      if (listing.isListed) continue;
      const facts = await findPublishFacts(tx, serviceId);
      if (facts === undefined) continue;
      const switchFacts = {
        serviceStatus: facts.status,
        lock: lockOf({
          serviceStatus: facts.status,
          categoryName: facts.categoryName,
          categoryAllowedGroupIds: facts.allowedGroupIds,
          retailGroupId: facts.retailGroupId ?? undefined,
        }),
      };
      // The listing route's rule: a listing the lock rule keeps off the shop (B2B only) stays off.
      if (switchRefusal(switchFacts, true) !== null) continue;
      await switchListing(tx, listing.id, true, this.clock.now(), switchFacts);
      await this.audit.record(tx, {
        action: 'listed on storefront',
        entityType: 'listing',
        entityId: listing.id,
        entityLabel: facts.name,
        before: { isListed: false },
        after: { isListed: true, serviceSwitchedOn: true },
      });
      switched.push(serviceId);
    }
    if (switched.length > 0) await this.signals.listingsChanged(tx, switched);
    await this.startRun(tx, unlisted, change.staffId);
  }

  /**
   * Tries the shop again for services staff just changed (decision 086).
   *
   * Why: a service staff make by hand starts automatic with no supplier, so its first way to the shop is a later change (manual
   * fulfilment, a supplier link, codes in stock, a price), which is not a switch from off to on. Only a live, active service with no
   * listing is taken: a listing that exists keeps its own switch (staff's, or the switch-on hand-over's). A service that a live
   * automatic run holds is left to that run, so two changes in a row make one run.
   *
   * Side effects (inside the caller's transaction): one `listing_publish_runs` row and one `storefront.publish_prepare` event, or
   * nothing.
   *
   * @param tx the change's transaction (it holds each service row lock)
   * @param change the services and who changed them
   */
  async servicesEdited(tx: DbExecutor, change: ShopHandOverChange): Promise<void> {
    const waiting = await servicesOffShopAndIdle(tx, sortedIds(change.serviceIds));
    await this.startRun(tx, await activeServiceIdsAmong(tx, waiting), change.staffId);
  }

  /**
   * Inserts one automatic run of some services, and its prepare event.
   *
   * Why: decision 083 (the hand-overs above) and decision 085 (its one-time retry of the removed holds, by the system): every automatic
   * run starts the same way, `preparing`, `auto` and `listed`, prepared and applied in the worker.
   *
   * Side effects: one `listing_publish_runs` row and one `storefront.publish_prepare` outbox event in the caller's transaction.
   *
   * @param tx the caller's transaction
   * @param serviceIds the services, in ascending order
   * @param staffId who asked (`requested_by`), or `null` for the system
   * @returns the new run's id, or `null` for an empty list (nothing is written)
   */
  async startRun(tx: DbExecutor, serviceIds: number[], staffId: number | null): Promise<number | null> {
    if (serviceIds.length === 0) return null;
    const scope: PublishScope = { kind: 'services', serviceIds };
    const run = await insertRun(tx, {
      status: 'preparing',
      source: 'console',
      scope,
      listed: true,
      auto: true,
      rulesVersion: NAMING_RULES_VERSION,
      requestedBy: staffId,
      heartbeatAt: this.clock.now(),
    });
    await this.outbox.prepareRequested(tx, run.id);
    return run.id;
  }
}
