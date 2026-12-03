# 086: a staff change to an active service that has no shop page tries the shop again

Status: accepted, 2026-12-03 (the owner's report from production: the service "CLAUDE AI - PRO PLAN - 1 Month", made by hand in the
console, never reached the shop; "the user creates a service by hand, it is set automatic, then I switch it to manual: when the user
switches, make sure the service goes live").

## What was wrong
Decision 083 hands a service to the shop in two moments only: an import that created it active, and a switch from off to on. A service
staff make with `POST /admin/services` is active and automatic from its first row and has no supplier, so it cannot be published at that
moment (`supplier_unavailable`), and the change that makes it sellable (manual fulfilment, a supplier link, codes in stock, a price) is
not a switch from off to on. Nothing tried again, and the service had no publish attempt at all, so the console showed no reason either.

## The rule
A staff write that can lift a publish block calls `ShopHandOver.servicesEdited` in its own transaction. The storefront
(`AutomaticPublish.servicesEdited`) takes a service only when it is live and active, has no listing row, and no automatic run is working
on it; those go into one automatic publish run (as the other hand-overs: `auto`, `listed`, `source = console`, prepared and applied in the
worker; a row that cannot be published ends with its reason, which `publishFailure` shows). The writes:
- `PATCH /admin/services/:id`: any edit that leaves the service active (a switch from off to on stays `servicesSwitchedOn`);
- `PUT /admin/services/:id/supplier-links`: a chain saved;
- `POST /admin/services/:id/inventory/import`: when at least one code was stored.

## What it leaves alone
- A service that has a listing row: the listing's own switch is staff's (and the switch-on hand-over's); an edit never lists it.
- A disabled or archived service, and a service a live automatic run holds (two changes in a row make one run).
- `POST /admin/services` itself: a new service is automatic with no supplier, so an attempt at that moment could only fail.
- Category writes (a group switched on, its ranks changed): not asked for; the services of such a group go on the shop at their next
  change or switch.

## Concurrency
Each service is judged under a transaction advisory lock of its own (`storefront:shop_again:<id>`, taken in id order), because the code
import only shares the service row: two changes at the same moment cannot both find the service idle. A service is therefore never put
in two live automatic runs by this path.

## Release
Backend only, no migration. A service made before this release that has no shop page goes on the shop at its next change.
