# Automatic publish (`src/modules/storefront/publish`)

Puts services on the shop by themselves (feature 31, decision 040; decision 083 made it automatic only): an automatic **run** (a row of
`listing_publish_runs` and its rows in `listing_publish_items`) is prepared by a background job (naming, slugs, the judgement of each row)
and applied by a second job that publishes one service per transaction. There is no route: decision 083 removed every route under
`/admin/publish-runs` (the previews, the row edits and the typed price there, the bulk changes, apply, cancel, the run switch, "Check
again", "Review the rest" and the console's reads). Staff fix a service that was not published in Product / Services and make its shop page
by hand (`POST /admin/service-listings`).

**Decision 083 (no shop price rules):** publishing writes no shop price. A row publishes at the shop price of now (catalog's `shopPrice`: the
price staff typed for the retail group, else the effective cost); the only price block is `price_missing` (flag `no_cost`: nothing typed and
a cost of 0). The price columns of the old row edits (`price_mode`, `price_override`, `replaces_price`, `rule_id`, `rule_price`) keep their
defaults, and `below_floor` and `cost_moved` are no longer decided (the values stay in the closed lists for the rows of older runs).

## What makes a run

Every run is `auto = true`, `listed = true`, applied by the worker acting as `system`; `requested_by` names the staff member whose action
handed the services over.

| Trigger | Where | The run |
| --- | --- | --- |
| A Quick add run that created services with `serviceStatus = active` | the suppliers module writes `supplier.quick_add_done` in the transaction that closes the run; job `publish_from_quick_add` (`PublishFromQuickAdd`) | `source = quick_add`, `source_run_id`, scope `{ kind: 'quickAddRun', runId }`; one per Quick add run (`ON CONFLICT (source_run_id)`) |
| `POST /admin/suppliers/:id/import` that created active services | the catalog's `ShopHandOver.servicesAdded`, called in the import's transaction; `AutomaticPublish` inserts the run and its `storefront.publish_prepare` event | `source = console`, scope `{ kind: 'services', serviceIds }` (the created ids, at most 500); one per call, made in that call's transaction |
| A service switched on (`PATCH /admin/services/:id` with `status` from `disabled` to `active`; the console's bulk Enable sends one such request per service) | `ShopHandOver.servicesSwitchedOn` in the switch's transaction | a listing that is off is switched on there and then (`listed on storefront`, by the staff member; a listing the lock rule keeps off, B2B only, stays off); a service without a listing goes into one run, `source = console`, scope `services`, one per call |
| A staff change to an active service that has no listing (decision 086: `PATCH /admin/services/:id` for an edit that leaves it active, `PUT /admin/services/:id/supplier-links`, `POST /admin/services/:id/inventory/import` that stored a code) | `ShopHandOver.servicesEdited` in the change's transaction | one automatic run of the service (`source = console`, scope `{ kind: 'services' }`), unless a live automatic run holds it; a service with a listing is left as it is |

The request's `publish` key of a Quick add is accepted and ignored: no `storefront:publish` check, no `needs_active` refusal. Switching a
service off needs nothing here: a disabled service's listing is locked off the shop (decision 083, point 5: one Active switch).

## Nothing is fixed automatically

"Publish what you can and let the owner fix the error" (decision 083): only a `ready` row is ticked. Every other row of a run ends
`skipped` with a reason (`leftOutReason`, applied in SQL by `skipLeftOutItems`): its blocking reason, else, on a row of a run prepared
before decision 085, the first flag that held it (`REVIEW_FLAGS`), else `left_out` (only rows of older runs that staff unticked). A
ticked row is judged again at apply on its locked service and is `published`, `skipped: already_listed` or `refused` with the re-check's
reason.

The catalog's `publishFailure` (`{ runId, reason, detail, at }`) and the attention reason `publish_failed` read the latest **automatic**
attempt with a result of a service that has no listing and show it whatever its result (refused or skipped); a later `published` row or a
listing clears it, and the rows of runs staff made on the old screens (`auto = false`) count for nothing. `publish_failed` also needs a
service the shop could sell (the catalog's `shopBlocked` is `null`): a file or B2B-only service is never in Needs attention for it.

Nothing ends without a result either: the services past the most a run takes end `skipped: over_limit` at once, and a run that stops (its
preparation fails, 20 rows fail, an error outside the rows, or the lost-work reconcile gives it up) gives every row it did not try
`skipped: failed` (`failUnfinishedItems`; a preparation first writes the rows of its scope it had not written, in a savepoint).

## Only the owner's settings block (decision 085)

The owner's order of 2026-12-02: no rule of the naming keeps a service off the shop. The blocks that stay follow the owner's settings or the
shop's facts: `already_listed`, `service_disabled`, `category_inactive`, `b2b_only`, `not_orderable` (file services),
`supplier_unavailable`, `out_of_stock`, `price_missing` (no typed price and a cost of 0) and `slug_taken` (only an address staff typed).

- **No holds.** `title_long` (over 100 characters), `duplicate_name`, `title_taken`, `quantity_text` and `multi_country` are information
  only: the row is `ready` and published (`itemState` reads the blocking reason alone; no new row is in `review`).
- **Long titles.** `title_too_long` is gone: a title over 200 characters is published whole (`public_title` is `text`; the slug base is cut
  at a hyphen within 120 characters by `slugFor`).
- **No empty title.** `title_missing` is gone from the evaluation: a row the naming leaves without a title (a name without a Latin word) is
  titled with the service's name, else its first supplier service's name (`withNameFallback`, the supplier names read by the catalog's
  `supplierServiceNamesOf` for those rows only); its address falls back to the supplier service's name's slug, else `service-<id>`. The
  publisher falls back the same way for a row prepared before decision 085 (the service's name, then `service-<id>` for the address); it
  keeps `title_missing` only for a service with no name at all.
- **One retry.** Migration 0079 asks for the job `publish_holds_retry` (`PublishHoldsRetry`, worker only): one automatic run of every
  live, active service without a listing whose latest automatic attempt ended with a removed reason (`REMOVED_HOLD_REASONS`). Nothing else
  is retried. No service is put in two live runs: one that a live automatic run holds is left to that run. A `preparing` run is prepared by
  the new code; a `queued` or `running` run the old code prepared is applied by the new code, which first ticks its rows that only a
  removed reason held (`tickRowsHeldByRemovedReasons`), so they are published (or end with a reason that stays) instead of ending with
  the old reason after the retry has run.

## Layers

| Layer | Files |
| --- | --- |
| Application | `application/automatic-publish.ts` (the hand-over of imported and switched-on services: fills the catalog's `ShopHandOver`), `publish-holds-retry.ts` (the one-time retry of decision 085), `publish-from-quick-add.ts` (the Quick add hand-over), `publish-preparer.ts` (the job), `publish-scope.ts` (the walk of a scope), `publish-draft-facts.ts` (the facts a row is judged on), `publish-runner.ts`, `publish-outbox.ts` (events) |
| Domain (pure) | `domain/publish-item.ts` (states, flags, the price of a row, `leftOutReason`, the closed lists), `publish-draft.ts` (what a row stores, the title and address fallback), `publish-run.ts` (retry, error text, audit label), `naming/` (title, slug, brand, carrier, country) |
| Infra | `infra/publish.repository.ts` (own tables: claims, guarded writes, the take-up of a stalled run) |
| Jobs | `jobs/publish.processors.ts` (`publish_prepare`, `publish_apply`, `publish_from_quick_add` on the `imports` queue), `jobs/publish-outbox-routes.ts`, `jobs/publish-reconcile.ts` (the lost-work pass, decisions 055 and 083), `jobs/publish-holds-retry.processor.ts` (`publish_holds_retry` on the `maintenance` queue, decision 085) |
| Modules | `publish-engine.module.ts` (API and worker: the engine and `AutomaticPublish`), `publish-worker.module.ts` (worker: the processors), `jobs/publish-holds-retry.module.ts` (worker: the one-time retry and its outbox route) |

## The scope

The rows of a run are the live services of the scope that have no listing (a switched-off listing counts as a listing: the switch-on
hands it over by switching it on). The scope `services` is the list an import or a switch-on handed over; the scope `quickAddRun` reads
`service_supplier_links.import_run_id` (migration `0045_quick_add_publish`, written by Quick add's `insertFirstLink`) through the catalog, in
keyset pages of 1000. A scope of another kind (a run of the old console screens) holds nothing.

## Supply (decision 069)

An automatic service needs supply to be published: a usable supplier link, or, for a service delivered from code stock, one available
code (catalog `supplyStates`, the rule `supplyStateOf`). A stock service with neither is `blocked: out_of_stock` (judged right after
`supplier_unavailable`). A manual service is never blocked for supply.

## Prepare (`publish_prepare`)

1. Claim: `prepare_claimed_at` set where the run is `preparing` and unclaimed; no row, nothing to do.
2. The services of the scope, at most 5000 (more: the first 5000 and a note in `error`: `scopeTruncatedError`).
3. The rows, in batches of 500; the services past the 5000 get a row `skipped: over_limit` at once (`insertSkippedItems`).
4. Detection in memory over the whole run (`nameAll`, `assignSlugs`): the cut of a title and the uniqueness of titles and slugs need every
   title. A service whose type is `imei`, or that has a field flagged as the main input, is named by the IMEI rules.
5. Evaluation on the facts of now (`evaluateItem`, `decidePrice`); one `UPDATE ... FROM (VALUES ...)` per 200 rows; a heartbeat after
   every batch and page, guarded on `preparing` and on the worker's own claim (`prepare_claimed_at`, `PrepareWorker`): a worker that only
   slept while the reconcile took the run up stops at its next step.
6. Close, guarded on `preparing` and the claim: `total`, `prepared_at`; an automatic run becomes `queued` with the event `storefront.publish_apply` and the
   audit row `started publishing to the storefront` by `system`, whatever it ticked (the apply gives every row its reason). A run of the old
   console screens (`auto = false`) becomes a `draft` that nothing applies.
7. An unexpected error closes the run `failed` with its message (guarded on the claim), gives every row of its scope without a result
   `skipped: failed`, writes the counters, and rethrows.

## Apply (`publish_apply`)

The claim moves a `queued` run to `running` and raises `attempt`; every later write requires that number. The rows left out get their
result first (under the run row `FOR SHARE`); then each ticked row is its own transaction, in the lock order of plan 31 section 6.5: the
service, the run (`FOR SHARE`), the item, then what `ListingPublisher` writes (the listing and its switch, the search signal, the audit row
`published to the storefront`; no price). Twenty unexpected failures close the run `failed`; a run closed `failed` gives the rows it did not
try `skipped: failed`. The close counts the rows, writes the audit row
`published services to the storefront` and moves the catalog price version once when something was published.

## Lost jobs and stalled runs (decisions 055 and 083)

`PublishReconcilePass` (kind `publish_runs`, in `PublishWorkerModule`) is the publish runs' pass of the platform's `lost_work_reconcile`. It
watches two waits of a run: a preparation (unclaimed, or, for an automatic run, claimed with no heartbeat for five minutes,
`PUBLISH_STALE_MS`) and an apply (`queued`, or, for an automatic run, `running` with no heartbeat for five minutes). A run staff made by
hand on the old screens is never taken up (migration `0077` cancelled every unfinished one). When the newest request of that wait has had no live job for 10 minutes it
asks again (`reconcile: true`), under the run's lock after the same check; a stalled run is taken up first (decision 083: no route resumes a
run): the preparation's claim is cleared and its rows deleted (`releaseStalledPrepare`), or the apply goes back to `queued`
(`requeueStalledApply`; the rows with a result keep it, the next claim raises `attempt`, so a worker that only slept writes nothing more).
After three re-requests it gives the run up (`giveUpRun`): `failed` with `RUN_GIVEN_UP_ERROR`, the rows of a preparation's scope it had not
written are written, every row without a result ends `skipped: failed` and the counters come from the rows, so `publish_failed` tells the
owner, who makes those shop pages by hand. A run switch an older run still has queued (`switch_status`) is not asked for again. The Quick add hand-over
(`supplier.quick_add_done`) is not asked for again.

## Tables and keys

Owns `listing_publish_runs` and `listing_publish_items` (`scripts/module-map.mjs`); `service_listings` is the storefront's own too. The run
switch's columns (`switch_status`, `switch_listed`, the two counters, `switch_error`) and `replaced_by_run_id` stay in the schema, written by
nothing since decision 083, for a later contract release. Reads `services`, `service_categories`, `service_fields` and `client_groups` with
plain selects (the DEVIATION note of `infra/foreign-reads.repository.ts`), and through the catalog's public reads the services of a Quick add
run and the supply of a service. No cache key.
