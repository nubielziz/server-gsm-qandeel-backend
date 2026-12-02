-- The shop sells at the API cost unless staff typed a price; no shop price rules; a clearance switch; publishing is automatic (backend
-- decision 083, the owner's order of 2026-12-02: "delete rule price", "same price api base and let the owner set prices", "a switch in
-- Set Pricing", "load this logic in background").
--
-- 1. Clearance: while a service's switch is on, the floor of every price of it (base, group, client, shop) is the least amount, 0.0001,
--    instead of its cost; only an Owner turns it on or off. Additive, written as drizzle-kit generated it; every service starts off.
ALTER TABLE "services" ADD COLUMN "allow_below_cost" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- 2. The shop prices a retail price rule made are deleted ("delete it"): the retail group's price row of every service whose price
--    followed a rule (it has a `retail_price_follows` row). Such a service now sells at its cost until staff type a price. Typed shop
--    prices (no follow row) are kept.
DELETE FROM "service_group_prices" gp
 USING "client_groups" g
 WHERE g."id" = gp."group_id"
   AND g."kind" = 'b2c_retail'
   AND EXISTS (SELECT 1 FROM "retail_price_follows" f WHERE f."service_id" = gp."service_id");--> statement-breakpoint
-- 3. The rule state goes: every follow row and every price change (the proposals included). The tables stay in the schema, read and
--    written by nothing, for a later contract release.
DELETE FROM "retail_price_follows";--> statement-breakpoint
DELETE FROM "retail_price_changes";--> statement-breakpoint
-- 4. Every rule is soft-deleted (`retail_price_rules_deleted_check`: a deleted rule is inactive); the history keeps its name.
UPDATE "retail_price_rules"
   SET "deleted_at" = now(),
       "is_active" = false,
       "updated_at" = now()
 WHERE "deleted_at" IS NULL;--> statement-breakpoint
-- 5. No publish run staff made by hand on the old screens (`auto = false`) can ever resume: every one of them that is unfinished
--    (preparing, draft, queued or running) is cancelled, with a finished time, so neither a worker nor the lost-work reconcile takes it up
--    and nothing is published that nobody asked for since. Automatic runs are not touched.
UPDATE "listing_publish_runs"
   SET "status" = 'cancelled',
       "finished_at" = coalesce("finished_at", now()),
       "updated_at" = now()
 WHERE NOT "auto"
   AND "status" IN ('preparing', 'draft', 'queued', 'running');
