# 087: a fifth service type, `rent`

Status: accepted, 2026-12-03 (the owner's order: "add a new service type: rent"). Tool and account rentals ("UnlockTool 6 hours", "Chimera
1 day") are sold by the hour or the day and do not fit the four types the catalog had (`imei`, `server`, `remote`, `file`).

## Context
The service type is a closed list, `SERVICE_TYPES` in `src/modules/catalog/db/schema.ts`. Four CHECK constraints are built from it
(`services_type_check`, `service_categories_type_check`, `retail_price_rules_service_type_check`, `orders_type_check`), and a handful of
places keep their own copy of the list or branch on one type: the order input, the shop naming, the Dhru list, the code the server makes,
the dashboard and the pipeline health.

## Decision
`rent` is a full fifth value of `SERVICE_TYPES`, appended last: `['imei', 'server', 'remote', 'file', 'rent']`. Migration
`0080_rent_service_type` replaces the four CHECK constraints (the four pairs of statements drizzle-kit wrote from the schema; no data
step: nothing stored changes). Staff make a rent group and rent services by hand in the console; a rent service may be delivered by hand,
from code stock or through a linked supplier service, exactly like a `server` service.

## What behaves as a server service
Everywhere the code branches on the type, `rent` takes the `server` branch:
- **Order input**: the custom fields only; the main input is the flagged field, else the first required field by form order
  (`mainInputOf`, the `server` and `remote` case). No default IMEI field on create, no file upload and no file-only rule.
- **Shop publish, naming and titles**: `namingKind('rent')` is `server` (the server rules; a rent service is not named by the IMEI
  rules unless it has a main-input field, as a `server` one). `namingTypeOf` names the case instead of falling back.
- **Dhru `imeiservicelist`**: a rent service is listed in the SERVER group (`DHRU_TYPES.rent = 'SERVER'`: `GROUPTYPE` and
  `SERVICETYPE` `SERVER`, the fields' `type` `serviceserver`). Every Dhru order path that takes a `server` service takes a rent one:
  they branch on `file` only.
- **The code the server makes**: `RENT-<id>` (`SERVICE_CODE_PREFIX.rent`).
- **Dashboards and health**: the queue rows, the orders-by-type counts and the pipeline's success rates by service type gain a `rent`
  row or key (zero when no rent order exists).
- **Supplier links**: staff may link a rent service to a supplier service by hand; no rule compares the type of a service with the
  supplier service's kind there, and none was added.

## What it does not do
- **No supplier type becomes `rent`.** Decision 085 keeps the supplier's kind: `IMPORTABLE_TYPES` stays `imei`, `server`, `remote`,
  `file`, so an import, the preview and the Quick add never create a rent service. A category holds one type (decision 063), so a
  server supplier service cannot be imported into a rent group (the existing `kind_mismatch` refusal); staff add the service by hand
  and link it.
- No rent demo services, no new setting, route, permission, cache key or job.

## Consequences
- The wire enums that list the types (`type` of a service, a category, an order, the shop's catalog and search filters, the dashboard
  and system health) gain the word `rent`. The console and the shop learn it in their own changes; the lead regenerates the contract and
  OpenAPI documents after the merge.
- Rows written before the migration are untouched; the migration is a metadata change (the constraints are re-created and checked once
  against the existing rows, which hold only the four old words).
