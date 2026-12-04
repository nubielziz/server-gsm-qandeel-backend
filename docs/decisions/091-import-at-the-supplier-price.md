# 091: an imported service starts at the supplier's price; no suggested profit

Status: accepted, 2026-12-04 (the owner's order, after asking why an imported price already carried a profit: "when I import from the supplier
API I want the price the same", and, offered a console setting or a fixed rule, "option 2": no profit, fixed, no setting). Supersedes the
suggested profit of RESOLUTIONS catalog-9 and point 5 of decision 081. Decisions 081 (the floor is the cost) and 083 (the shop sells at the cost
unless staff typed a price) stand.

**Context.** A service made by the supplier import or by Quick add started at its cost plus a suggested profit (6 % of the cost, at least 0.02):
on production 101 of the 102 active services with a cost carried exactly that. The shop already sold at the cost (decision 083), so a shop
customer paid the cost while a merchant paid the cost plus 6 %, and the owner wants to set every profit themselves.

## The rule

1. **The first price of an imported service is its cost** (`importPrice`, `src/modules/catalog/domain/service-figures.ts`): the supplier's
   credit times the supplier's credit rate, with its four digits as they are; no percent and no rounding to cents. It is what the import
   (`POST /admin/suppliers/:id/import`) and Quick add store as `services.base_price`.
2. **A free item still starts at 0.0200**, as before: a price of 0 cannot be stored (`services_prices_check`: `base_price > 0`).
3. **The wire does not change.** The import preview keeps the key `suggestedPrice` (`null` for a `matching` item); its value is the same
   rule. The console's "Suggested price" column therefore shows the cost.
4. **No setting, no column, no migration.** `suggestedProfit` and its two constants are removed.

## What does not change

- **Services already imported keep their price** (the cost plus 6 %, or what staff typed since). Bringing them down is a change of stored
  prices on production, which the owner has not ordered.
- A `changed` item of a later import still only updates the linked service's cost, never its price.
- The price is a first price only: it does not follow the supplier afterwards. Staff may set any price from the cost up (decision 081).

## What follows from it

- A merchant and a shop customer now pay the same for a newly imported service with nothing typed: its cost.
- **Every rise of a supplier's price now puts the service under its floor**: the service is sold at the new cost (the resolver clamps to the
  cost, decision 081, so no order loses money against the supplier) and shows the attention reason `below_floor` until staff raise the price.
  With the 6 % only a rise above 6 % did that. When a supplier lowers its price the service keeps its price, which is then above the cost.
- The payment gateway's fee is not part of the cost (decision 081): a service sold at the cost loses the fee on a paid order.

## The lead's choice the owner may overrule

- The free item's first price stays 0.0200 rather than a smaller amount: it is what such a service got before, and the owner did not speak
  of free services.

## Checked by

`test/unit/modules/catalog/domain/service-figures.spec.ts` (`importPrice`: the cost itself with four digits, 0.0200 for a free item, a negative
cost refused), `test/integration/suppliers/suppliers-admin.test.ts` (the preview's `suggestedPrice` and the price of an imported service),
`test/integration/suppliers/supplier-import-options.test.ts` and `test/integration/suppliers/supplier-quick-add.test.ts` (the same for the
import's options and for Quick add).
