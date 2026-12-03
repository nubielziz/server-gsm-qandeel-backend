-- Backend decision 085 (the owner's order of 2026-12-02): services keep their supplier's kind, and the shop publish keeps only the blocks that
-- follow the owner's settings. Both data steps need application code (the catalog's group lookup, search signals, audit rows and price
-- version; the storefront's automatic run), so this migration only asks for each once, through the outbox, like 0046 and 0048:
-- 1. `catalog.service_kinds_restore`: the worker's relay turns it into the job `service_kinds_restore` (`ServiceKindRestore`), which moves
--    every live `server` service whose supplier links all point at a supplier service of type IMEI back to `imei`, into the `imei` group of
--    the same name (made when missing), and deletes a `server` group the move left with no service row. Event type:
--    `SERVICE_KINDS_RESTORE_EVENT`.
-- 2. `storefront.publish_holds_retry`: the job `publish_holds_retry` (`PublishHoldsRetry`) makes one automatic publish run of every live,
--    active service without a listing whose latest automatic attempt ended with a removed reason. Event type: `PUBLISH_HOLDS_RETRY_EVENT`.
-- Tests keep the event types equal to the constants. Only the worker registers the two routes, so the API of the release before never
-- relays them.
INSERT INTO "outbox_events" ("type", "aggregate_type", "aggregate_id", "payload")
VALUES ('catalog.service_kinds_restore', 'services', 1, '{"meta": {}}'::jsonb);
--> statement-breakpoint
INSERT INTO "outbox_events" ("type", "aggregate_type", "aggregate_id", "payload")
VALUES ('storefront.publish_holds_retry', 'listing_publish_runs', 1, '{"meta": {}}'::jsonb);
