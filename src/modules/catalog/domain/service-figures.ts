// The worked-out figures of a service: the suggested profit of an import, the price floor, the margin and "below floor".
// Pure functions of exact decimals (decision 011); `infra/service-figures.sql.ts` writes the same rules in SQL for the list.
import { Decimal } from 'decimal.js';
import { Money } from '../../../common/money';

/** The share of the cost the suggested profit of an imported service is: 6 %. */
const SUGGESTED_PROFIT_PERCENT = 6n;
/** The least suggested profit, in cents. */
const SUGGESTED_PROFIT_LEAST_CENTS = 2n;
/** The least amount a `Money` can hold above zero: the floor of a service that costs nothing, or that is on clearance (decision 083). */
export const LEAST_PRICE = Money.of('0.0001');
/** A `Money` has 4 fraction digits; 10^4 turns the integer behind it into whole units. */
const MONEY_UNIT = 10_000n;

/**
 * The profit the suggested price of an imported service starts with: `max(round(6 % of the cost, 2), 0.02)`.
 *
 * Why: catalog-9: an imported service needs a first price above its cost. It is a suggestion only: staff may set any price from
 * the cost up (decision 081). The percent is taken exactly and rounded half-up to cents once; rounding to four digits first would
 * round some costs the other way (cost 0.4159 gives 0.024954, which is 0.02, not 0.03).
 *
 * @param cost the cost of the item
 * @returns the suggested profit, at least 0.02
 * @throws {RangeError} when the cost is negative
 */
export function suggestedProfit(cost: Money): Money {
  if (cost.isNegative()) throw new RangeError('A cost cannot be negative.');
  const units = BigInt(cost.toWire().replace('.', ''));
  // cost (in 1/10^4) x 6 % is in 1/10^6; 10^4 of those make a cent; add half a cent before the integer division.
  const cents = (units * SUGGESTED_PROFIT_PERCENT + MONEY_UNIT / 2n) / MONEY_UNIT;
  const chosen = cents > SUGGESTED_PROFIT_LEAST_CENTS ? cents : SUGGESTED_PROFIT_LEAST_CENTS;
  return Money.of(`${chosen / 100n}.${(chosen % 100n).toString().padStart(2, '0')}`);
}

/**
 * The lowest price a service may be sold at: its effective cost, or the least amount while the service is on clearance.
 *
 * Why: decision 081 (the owner's ruling): staff set any price they like as long as it is not a loss, so there is no minimum profit
 * and no markup the shop price must keep. A service that costs nothing still has a price above zero (a discount rule can otherwise
 * take the resolved price to zero or under it), so its floor is the least amount above zero. Decision 083 (clearance): while an Owner
 * allows selling a service below its cost (`services.allow_below_cost`), the floor of every price of it (base, group, client, shop) is
 * that least amount, so a price under the cost is saved and never lifted. The one floor rule of the system: `floorPriceSql` is its SQL
 * twin (a test keeps them equal).
 *
 * @param effectiveCost the effective cost of the service
 * @param allowBelowCost the service's clearance switch (`services.allow_below_cost`)
 * @returns the floor price
 */
export function floorPrice(effectiveCost: Money, allowBelowCost: boolean): Money {
  if (allowBelowCost) return LEAST_PRICE;
  return effectiveCost.isPositive() ? effectiveCost : LEAST_PRICE;
}

/**
 * The shop's price of one unit of a listed service before the floor: the shop price staff typed, else the effective cost.
 *
 * Why: decision 083 ("same price api base and let the owner set prices"): the shop sells at the API cost (the effective cost, decision
 * 069) unless staff typed a price for the retail group; no rule makes a shop price any more. A service that costs nothing and has no
 * typed price has no shop price, so the shop does not sell it (the publish blocks it `price_missing` / `no_cost`). The shop charges
 * the larger of this and the floor (`retailNet` of the storefront). `RetailPrices.quotes` is the one reader that applies it; the SQL
 * twin of "has a shop price" is `shopPricedSql` of the storefront's service reads.
 *
 * @param typed the shop price staff typed (the retail group's price row), or `null`
 * @param effectiveCost the effective cost of the service
 * @returns the typed price, else the cost when it is above zero, else `null`
 */
export function shopPrice(typed: Money | null, effectiveCost: Money): Money | null {
  if (typed !== null) return typed;
  return effectiveCost.isPositive() ? effectiveCost : null;
}

/**
 * The margin of a price over a cost, in percent of the price, with four fraction digits.
 *
 * Why: `marginPct` of a service row is `(basePrice - cost) / basePrice x 100` (RESOLUTIONS catalog-1).
 *
 * @param basePrice the price (above zero)
 * @param cost the effective cost
 * @returns the margin as a decimal string such as `'38.4615'` (negative below cost)
 * @throws {RangeError} when the price is not above zero
 */
export function marginPercent(basePrice: Money, cost: Money): string {
  if (!basePrice.isPositive()) throw new RangeError('A margin needs a price above zero.');
  return new Decimal(basePrice.sub(cost).toWire())
    .mul(100)
    .div(basePrice.toWire())
    .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    .toFixed(4);
}

/**
 * Tells whether a price is under the floor.
 *
 * @param basePrice the price
 * @param floor the floor price
 * @returns true when the price is strictly below the floor
 */
export function isBelowFloor(basePrice: Money, floor: Money): boolean {
  return basePrice.cmp(floor) < 0;
}

/**
 * Writes an amount for a message to staff: dollars with at least two and at most four decimals (`$12.50`, `$0.0825`).
 *
 * @param amount the amount
 * @returns the text
 */
export function dollars(amount: Money): string {
  const [whole, fraction = ''] = amount.toWire().split('.');
  const trimmed = fraction.replace(/0+$/, '').padEnd(2, '0');
  return `$${whole}.${trimmed}`;
}

/**
 * Writes a number of minutes as the delivery time text of a service (`15 min`, `2 hours`, `1 day`).
 *
 * Why: `services.delivery_time` is display text derived from `sla_minutes` by the writer (schema note B21); the storefront and
 * the merchant catalog show it.
 *
 * @param minutes the SLA in minutes (at least 1)
 * @returns the text; a mixed value reads `1 h 30 min` or `1 d 6 h`
 * @throws {RangeError} when the minutes are not a whole number from 1
 */
export function deliveryTimeText(minutes: number): string {
  if (!Number.isInteger(minutes) || minutes < 1)
    throw new RangeError('The SLA must be a whole number of minutes from 1.');
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest === 0 ? plural(hours, 'hour') : `${hours} h ${rest} min`;
  }
  const days = Math.floor(minutes / 1440);
  const restHours = Math.floor((minutes % 1440) / 60);
  const restMinutes = minutes % 60;
  if (restHours === 0 && restMinutes === 0) return plural(days, 'day');
  return restMinutes === 0 ? `${days} d ${restHours} h` : `${days} d ${restHours} h ${restMinutes} min`;
}
