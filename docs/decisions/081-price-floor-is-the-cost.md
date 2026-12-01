# 081: the price floor is the cost; no minimum profit

Status: accepted, 2026-12-01 (the owner's ruling, from the console's Pricing page: "remove the minimum profit system; staff are free to set
the price as long as it is not a loss"). Supersedes the minimum profit of RESOLUTIONS catalog-1 and catalog-4, the two floors of catalog-12 and
b2c-7, and the markup rule of the storefront (base price x 1.10). Decisions 040 (retail price rules), 046 and 069 stand, with this floor.

**Context.** A service of cost 130.00 refused a base price of 131.00 (cost + 6 % = 137.80) and a shop price of 131.00 (base x 1.10 = 151.58).

## The rule

1. **The floor of every price is the effective cost** (`floorPrice`, its SQL twin `floorPriceSql`): base, group, client and shop price, for every
   group. A price equal to the cost is accepted; under it is `422` (codes as before) with "Below the cost of $X. Enter the cost or more.".
2. **A service that costs nothing has the floor 0.0001**, the least amount above zero: a discount rule could otherwise resolve a price to zero or
   under it, and no order may be posted at that.
3. **The resolver clamps to the cost** (it clamped to cost + minimum profit). The shop charges `max(retail price, cost)`, rounded up to cents.
4. **Nothing is dropped from the database or the wire.** `services.min_profit` and `pricing_rules.min_profit` stay, are still accepted, and count
   for nothing; `Service.minProfit` and `resolve.minProfit` answer `0.0000`. No migration, and the console and
   the backend can be released in either order.
5. **The 6 % stays only as a suggestion:** a service imported from a supplier starts at cost + `suggestedProfit` (`max(6 %, 0.02)`), and staff may
   change it to anything from the cost up.

## What moves when this is released

- A price that was lifted to the old floor falls to its own figure, never under the cost: a group discount or a discount rule that ran into the
  6 %, or a following shop price whose rule gives less than base x 1.10 (the follow pass moves it as `floor_changed`).
- When a supplier raises a cost over a price, the service is sold at the new cost (no profit) until staff raise the price; it was cost + 6 %.
- The shop price may now be under the merchants' base price: nothing stops it, by the owner's ruling.
- The payment gateway's fee is not part of the cost: a price at the cost can lose the fee.
