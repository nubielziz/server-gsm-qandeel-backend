// Clearance (decision 083): an Owner may let a service be sold below its cost ("a switch in Set Pricing", no end date). The words of the
// refusal and of the audit rows, and what turning the switch off raises. Pure: the use case is ServiceAdminService.update.
import { Money } from '../../../common/money';

/** What a staff member who is not an Owner reads when they try to change the switch (`403 FORBIDDEN`). */
export const BELOW_COST_OWNER_DETAIL = 'Only an Owner can allow selling below the cost.';

/**
 * The audit action of a change of the switch.
 *
 * Why: decision 083: every change of the switch is audited with its own words, so the service's history says who allowed a loss.
 *
 * @param on the switch after the change
 * @returns `allowed selling below cost for` or `stopped selling below cost for`
 */
export function clearanceAuditAction(on: boolean): string {
  return on ? 'allowed selling below cost for' : 'stopped selling below cost for';
}

/** The prices that turning the switch off raised to the floor, each with the price it had before (4-decimal money text). */
export interface RaisedPrices {
  /** The base price before, when it was raised. */
  readonly basePrice?: string;
  /** Group id to the price before, for the merchant groups' fixed prices that were raised. */
  readonly groupPrices: Readonly<Record<string, string>>;
  /** Merchant id to the price before, for the client prices that were raised. */
  readonly clientPrices: Readonly<Record<string, string>>;
  /** The typed shop price before, when it was raised. */
  readonly shopPrice?: string;
}

/**
 * Tells whether a stored price has to be raised when the switch goes off, and to what.
 *
 * Why: decision 083: turning clearance off raises every stored price under the cost to the cost, in the same transaction, so no price
 * stays under the floor the service is back to (`floorPrice(cost, false)`, which the caller passes).
 *
 * @param price the stored price
 * @param floor the floor once the switch is off
 * @returns the floor when the price is under it, else `null` (the price stays)
 */
export function raisedPrice(price: Money, floor: Money): Money | null {
  return price.cmp(floor) < 0 ? floor : null;
}
