// The seam from the catalog's and the suppliers' writes to the shop (decision 083): services that were added active, or switched on, go on
// the shop by themselves. Declared here (the catalog and the suppliers import the catalog, never the storefront); the storefront's publish
// engine registers the implementation at boot.
import { Injectable } from '@nestjs/common';
import type { DbExecutor } from '../../../infra/db';

/** What a hand-over names: the services, and the staff member whose action handed them over. */
export interface ShopHandOverChange {
  /** The services (live, `active`), in any order; repeats count once. */
  readonly serviceIds: readonly number[];
  /** The staff member who imported or switched them on, or `null` (the system). */
  readonly staffId: number | null;
}

/**
 * What the shop does with services the catalog or the suppliers hand over (the storefront implements it).
 *
 * Why: decision 083, points 4 and 5 ("load this logic in background and publish group or single services"; one Active switch for
 * merchants and the shop): the catalog and the suppliers modules cannot import the storefront (it imports them), and the hand-over must
 * be in the writer's transaction, so a service is never added or switched on without its way to the shop.
 */
export interface ShopHandOverPort {
  /**
   * Hands services an import created to one automatic publish run (one run per call).
   *
   * @param tx the import's transaction (the services are written, their rows locked or new)
   * @param change the services and who imported them
   */
  servicesAdded(tx: DbExecutor, change: ShopHandOverChange): Promise<void>;
  /**
   * Puts services that were switched on back on the shop: a listing is switched on, a service without one goes into one automatic
   * publish run (one run per call).
   *
   * @param tx the switch's transaction (it holds each service row lock)
   * @param change the services and who switched them on
   */
  servicesSwitchedOn(tx: DbExecutor, change: ShopHandOverChange): Promise<void>;
}

/**
 * The slot the storefront fills with its {@link ShopHandOverPort}, and the door the catalog and the suppliers call.
 *
 * Why: decision 083: `PATCH /admin/services/:id` (a service switched on) and `POST /admin/suppliers/:id/import` (services created active)
 * hand their services to the shop in their own transaction, through this one class. It is provided once by the global `CatalogModule`;
 * the storefront's publish engine registers itself at boot, in both processes.
 *
 * Side effects (of the implementation): writes `service_listings`, `listing_publish_runs`, `audit_logs` and `outbox_events`.
 */
@Injectable()
export class ShopHandOver {
  private port: ShopHandOverPort | undefined;

  /**
   * Registers the implementation (the storefront, at boot).
   *
   * @param port what the shop does with the services handed over
   * @throws {Error} when an implementation is registered already (a boot-time programming error)
   */
  register(port: ShopHandOverPort): void {
    if (this.port !== undefined) throw new Error('The shop hand-over is registered already.');
    this.port = port;
  }

  /**
   * Hands services an import created to the shop.
   *
   * @param tx the import's transaction
   * @param change the services and who imported them
   * @returns when the shop's writes are done, in the caller's transaction
   * @throws {Error} when the storefront has not registered in this process (a wiring bug, never a client error)
   */
  servicesAdded(tx: DbExecutor, change: ShopHandOverChange): Promise<void> {
    return this.required().servicesAdded(tx, change);
  }

  /**
   * Puts services that were switched on back on the shop.
   *
   * @param tx the switch's transaction
   * @param change the services and who switched them on
   * @returns when the shop's writes are done, in the caller's transaction
   * @throws {Error} when the storefront has not registered in this process (a wiring bug, never a client error)
   */
  servicesSwitchedOn(tx: DbExecutor, change: ShopHandOverChange): Promise<void> {
    return this.required().servicesSwitchedOn(tx, change);
  }

  private required(): ShopHandOverPort {
    if (this.port === undefined) {
      throw new Error('The storefront has not registered the shop hand-over in this process.');
    }
    return this.port;
  }
}
