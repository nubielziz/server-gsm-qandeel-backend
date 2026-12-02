// The service figures as SQL expressions over `services`: the floor price, the margin and "below floor". They are the SQL form of
// domain/service-figures.ts (a test keeps them equal), so the list can filter and sort on them.
import { type SQL, sql } from 'drizzle-orm';
import { services } from '../db/schema';

/**
 * The floor price: the effective cost, or the least amount above zero when the service costs nothing (decision 081) or is on clearance
 * (`allow_below_cost`, decision 083). The SQL twin of `floorPrice`.
 */
export const floorPriceSql: SQL<string> = sql`(case when ${services.allowBelowCost} then 0.0001 when ${services.effectiveCost} > 0 then ${services.effectiveCost} else 0.0001 end)::numeric(18,4)`;

/** `base_price < floor`: the price is strictly under the floor. */
export const belowFloorSql: SQL<boolean> = sql`(${services.basePrice} < ${floorPriceSql})`;

/** The margin on the price in percent with four decimals, `(base_price - cost) / base_price x 100`; `base_price` is above zero. */
export const marginPctSql: SQL<string> = sql`round((${services.basePrice} - ${services.effectiveCost}) * 100 / ${services.basePrice}, 4)`;
