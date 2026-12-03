-- A fifth service type, rent (backend decision 087): the check of the type of a service, a service category, a retail price rule and an order
-- lists it. The four statements drizzle-kit generated from the schema, as they came; no data step, no other column or table changes.
ALTER TABLE "orders" DROP CONSTRAINT "orders_type_check";--> statement-breakpoint
ALTER TABLE "retail_price_rules" DROP CONSTRAINT "retail_price_rules_service_type_check";--> statement-breakpoint
ALTER TABLE "service_categories" DROP CONSTRAINT "service_categories_type_check";--> statement-breakpoint
ALTER TABLE "services" DROP CONSTRAINT "services_type_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_type_check" CHECK ("orders"."type" in ('imei', 'server', 'remote', 'file', 'rent'));--> statement-breakpoint
ALTER TABLE "retail_price_rules" ADD CONSTRAINT "retail_price_rules_service_type_check" CHECK ("retail_price_rules"."service_type" in ('imei', 'server', 'remote', 'file', 'rent'));--> statement-breakpoint
ALTER TABLE "service_categories" ADD CONSTRAINT "service_categories_type_check" CHECK ("service_categories"."type" in ('imei', 'server', 'remote', 'file', 'rent'));--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_type_check" CHECK ("services"."type" in ('imei', 'server', 'remote', 'file', 'rent'));