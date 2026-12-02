-- A group's delete takes its services (backend decision 082). The owner's order of 2026-12-02: deleting a group deletes the services in it.
-- A service that orders, supplier links, listings, codes, checkout sessions or help articles use is archived as before (RESOLUTIONS catalog-3)
-- and loses its group, so the group row can go: services.category_id may now be null, and only on an archived service. The two statements
-- drizzle-kit generated from the schema, as they came. No data step: every stored service keeps its group, and the API of the release before
-- never writes a null (it reads archived services only through left joins), so this can be applied before the new API starts.
ALTER TABLE "services" ALTER COLUMN "category_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_category_check" CHECK ("services"."category_id" is not null or "services"."archived_at" is not null);