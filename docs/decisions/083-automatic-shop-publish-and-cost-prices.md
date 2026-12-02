# 083: the shop publishes by itself, at the API cost; no shop price rules; a clearance switch

Status: accepted, 2026-12-02 (the owner's order, with screenshots of the Suppliers page and Product / Services). Supersedes decision 040's
shop price rules (retail price rules, following, proposals) and the staff side of feature 31 (the bulk publish's screens and routes).
Decisions 069, 074-082 stand. The owner's words on each point are kept in the quotes.

## 1. No shop price rules ("delete rule price"; merchant rank rules stay)
- Removed: every route under `/admin/retail-price-rules` and `/admin/retail-price-changes`, the services behind them, the follow pass that moved
  rule prices when costs changed (its jobs, outbox routes and schedulers; docs/queues.md updated), the "following" state and the proposals.
  The merchant rank rules (`pricing_rules`, `/admin/pricing-rules`) are NOT touched.
- The attention reason `price_proposal` is gone (`ATTENTION_REASONS` = no_supplier, below_floor, publish_failed).
- A shop price is now only what staff typed (the retail group's fixed price, `RetailPrices.set`). On the wire a service's shop price source is
  `'manual' | null` (null = nothing typed); the keys about rules and waiting proposals are removed.
- Migration (one file): the shop prices a rule made are DELETED ("delete it"): the retail group's `service_group_prices` rows of every service
  that has a `retail_price_follows` row; then every row of `retail_price_follows` and `retail_price_changes` is deleted and every
  `retail_price_rules` row is soft-deleted (`deleted_at`, `is_active = false`). The three tables stay in the schema, read and written by
  nothing, for a later contract release. Typed shop prices are kept.

## 2. The shop sells at the API cost unless staff typed a price ("same price api base and let the owner set prices")
- The shop's unit price of a listed service = its typed shop price if any, else its effective cost (the API cost, decision 069). It is charged
  as `retailNet(price, floor)`: the larger of price and floor, rounded UP to whole cents. A service whose effective cost is 0 and that has no
  typed shop price has no shop price (not sellable; the publish blocks it as `price_missing`/`no_cost`).
- The admin listing reads, the shop's catalog, search pages and the checkout use one function for this price (catalog's `RetailPrices`).

## 3. Clearance: selling below the cost ("a switch in Set Pricing", no end date)
- New column `services.allow_below_cost boolean not null default false`; on the wire `allowBelowCost: boolean` on every admin service view
  (list row, detail, the price grid row) and accepted by `PATCH /admin/services/:id`. Changing it needs `pricing:update` AND an Owner
  (`requireOwner`): anyone else gets `403 FORBIDDEN` with the detail "Only an Owner can allow selling below the cost.". Audited
  (`allowed selling below cost for` / `stopped selling below cost for`), moves the catalog price version, writes the price signal.
- While it is on, the floor of every price of that service (base, group, client, shop) is the least amount, 0.0001, instead of the cost: a
  price under the cost is saved, the resolver does not lift a price to the cost, `floorPrice` on the wire is `0.0001` and `belowFloor` is
  false; the shop charges the typed price even under the cost. Orders placed at such a price post as any order (the loss is the margin).
- Turning it off raises, in the same transaction, every stored price of the service that is under its cost to the cost: the base price, its
  group prices, its client prices and its typed shop price; the audit row lists what was raised. A save of a client price takes the service
  row `FOR SHARE` before the price row (the lock order), so a save racing the switch turned off waits for it and is judged against the cost.
- The automatic dispatch (user rule 9, B117 (6)) never sends an order to a supplier that costs more than the price charged; an order of a
  service on clearance was sold under the cost on purpose, so for it that cost test is skipped and the first usable link by priority takes
  the order (the supplier still has to be active and still list the service). Without this a clearance order would stop `needs_attention`
  (`costs_more`).

## 4. Publishing is automatic; the Shop Publish screens are gone ("load this logic in background and publish group or single services")
- Removed: every route under `/admin/publish-runs` and the services that only serve them (the item edits, bulk, apply by staff, cancel, the run
  switch, copies, "review the rest", the console-only reads). The engine stays as an internal mechanism: automatic runs only
  (`auto = true`, `listed = true`), acting as `system`.
- An automatic run is made for: (a) a Quick add run that created services with `serviceStatus = active` (the request's `publish` key is
  accepted and ignored; no `storefront:publish` check, no `no_rule`/`needs_active` refusal); (b) `POST /admin/suppliers/:id/import` that
  created active services (one run, scope `services`, by outbox, idempotent per import call); (c) a service switched on (status disabled to
  active, through `PATCH /admin/services/:id` or any bulk path): a service with a listing gets `isListed = true`, one without a listing goes
  into one automatic run (one run per call for many).
- **No `storefront:publish` for these.** Switching a service on needs only what the switch needs (`catalog:update`), and an import or a
  Quick add only the permission of its own route: each puts services on the shop (a listing switched on, or a new shop page) without
  `storefront:publish`. This is the owner's order of one Active switch for merchants and the shop (point 5); decision 046, which put
  switching a listing on behind `storefront:publish`, is superseded on that point for these automatic paths. Making a shop page or
  switching a listing on by hand (`/admin/service-listings`) still needs it.
- **The most one run takes.** A run takes at most `MAX_PUBLISH_ITEMS` (5000) services of its scope, the first ones by id; its `error`
  says the scope was cut. Each service past the cut gets a row `skipped` with the reason `over_limit` at once (it is not tried), so its
  `publishFailure` tells the owner to make its page by hand.
- Nothing is fixed automatically ("publish what you can and let the owner fix the error"): a run publishes only the rows that are ready;
  every other row ends with a result and a reason (its blocking reason, or the first flag that needs a person). Publishing writes no shop price.
- The service's `publishFailure` (wire unchanged: `{ runId, reason, detail, at }`) and the attention reason `publish_failed` show the
  latest automatic attempt that did not publish a service that still has no listing, whatever its result (refused or skipped).
- The owner fixes such a service in Product / Services: the edit view's Retail Purchase part makes the shop page by hand
  (`POST /admin/service-listings`, unchanged).

## 5. One switch for merchants and the shop ("Active ... to both b2b and b2c")
- The console shows one Active switch per service (its status). On the server, switching a service on also puts it on the shop (point 4c);
  switching it off hides it from both (a disabled service's listing is already locked). The listing's own `isListed` stays in the API.

## Decided while building points 4 and 5 (the lead may overrule)

- **The hand-over seam.** An import and a service switched on reach the shop through the catalog's `ShopHandOver` (`ports/shop-hand-over.ts`,
  provided by the global `CatalogModule`), which the storefront's `AutomaticPublish` fills at boot: the catalog and the suppliers module never
  import the storefront (it imports them). It runs in the writer's transaction: a listing is switched on there, and a run is inserted with its
  `storefront.publish_prepare` outbox event, so the slow work (prepare, apply) goes through the outbox and each call makes exactly one run (the
  idempotency "per import call" is the call's own transaction). An outbox event from the import could not carry the ids: an outbox list holds
  at most 50 (an import creates up to 500).
- **No new run source.** The runs of an import and of a switch-on are `source = console` (a staff action in the console) with `requested_by` the
  staff member; no migration of the source check.
- **Quick add.** `publish_mode` is stored from `serviceStatus` (`listed` for active, `none` for disabled) and named by the audit row of the
  close; the hand-over event carries `listed: true` always. The run views (`POST .../quick-add`, `GET .../quick-add/:runId`,
  `service-groups.latestRun`) no longer carry `publish`: the console branch of this release dropped it from its type and mocks.
- **The reason of a row left out** is its blocking reason, else the first of the naming's hard flags (`REVIEW_FLAGS`: `title_long`,
  `duplicate_name`, `title_taken`, `quantity_text`, `multi_country`), else `left_out` (rows of older runs only); the result is `skipped`. An
  automatic run always queues its apply, also when nothing is ticked, so every row ends with a reason.
- **`publishFailure` / `publish_failed`** read automatic runs only (`auto = true`); the rows of runs staff made on the old screens count for nothing.
  `publish_failed` also needs a service the shop could sell (`shopBlocked` is `null`): a file service, a B2B-only one or one whose group is
  off ends every attempt `skipped` with that block and would otherwise wait in Needs attention for ever; its `shopBlocked` says why.
- **A stalled run is taken up** by the lost-work reconcile (no route resumes a run any more): a claimed preparation or a `running` apply of an
  automatic run with no heartbeat for five minutes is freed (the claim cleared and its rows deleted, or the run queued again) and its job
  asked for again, at most three times (decision 055). Every write of a preparation requires its own claim time and every write of an apply
  its own `attempt`, so a worker that only slept writes nothing after the take-up. A run staff made by hand is never taken up: migration
  `0077` cancels every unfinished one (`preparing`, `draft`, `queued`, `running` to `cancelled`, with a finished time).
- **Nothing ends without a reason.** After the third request the reconcile gives the run up: it closes `failed`, a preparation's scope gets
  the rows it had not written, and every row without a result ends `skipped` with the reason `failed`. A preparation that fails, and a run
  that fails (20 failed rows, an error outside the rows), do the same with the rows they did not try. So the attention reason
  `publish_failed` and `publishFailure` tell the owner, who makes those pages by hand.
- **A switch-on and the lock rule.** A listing of a service the shop may not sell (B2B only) stays off when the service is switched on; no run.
- **Clearing a typed shop price.** `PATCH /admin/service-listings/:id` takes `retailPrice: null` (`RetailPrices.clear`; audited `changed retail
  price of` with `retailPrice: null` after; nothing typed: nothing changes) and `PUT /admin/services/:id/group-prices` takes a row `price: null`
  (no fixed price for the group; for the retail group the typed price goes whatever `retailPriceSeen` says). The price grid saves through the
  group price route, so it has the same `null`.
- **The notice `retail.prices_followed`** is gone from the code (nothing sends it); migration `0078_retire_follow_notice` deletes its two default
  templates.
- **Left in the schema, written by nothing:** the run switch's columns, `replaced_by_run_id` and the price columns of the row edits
  (`price_mode`, `price_override`, `replaces_price`, `rule_id`, `rule_price`). Drafts of the old screens stay as they are; nothing applies them.

## Release
Backend first, then the console (the console's own decision 047 is the screens). The migration deletes data the owner asked to delete; take a
database backup before the release.
