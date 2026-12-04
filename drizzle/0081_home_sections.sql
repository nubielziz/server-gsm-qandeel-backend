-- Home sections (backend decision 089). The owner's order of 2026-12-04: staff build the part of the shop's home page below the hero and the
-- brand tiles from sections that the console manages: a row of service cards (picked by staff, featured, best sellers, newest, or the services
-- of one group) or a row of promotion pictures. Three new tables, written as drizzle-kit generated them (the foreign key to files is restrict: a
-- section picture's file is never deleted while a row uses it; a deleted section takes its picks and picture rows with it; a deleted group
-- sets the section's category_id to null). The last statement inserts the three starting sections, so the home page is not empty the day this
-- ships: "Featured services", "Best sellers" and "New arrivals", active, at positions 1, 2 and 3, eight services each. Staff can change or
-- delete them like any other section. No other table, row, cache key or search document is touched, and the API of the release before never
-- reads the new tables.
CREATE TABLE "home_section_images" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "home_section_images_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"section_id" bigint NOT NULL,
	"image_file_id" bigint NOT NULL,
	"image_width" integer NOT NULL,
	"image_height" integer NOT NULL,
	"title" text NOT NULL,
	"link_url" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "home_section_images_title_check" CHECK (char_length("home_section_images"."title") between 1 and 120),
	CONSTRAINT "home_section_images_link_url_check" CHECK ("home_section_images"."link_url" is null or char_length("home_section_images"."link_url") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "home_section_services" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "home_section_services_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"section_id" bigint NOT NULL,
	"service_id" bigint NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "home_section_services_uq" UNIQUE("section_id","service_id")
);
--> statement-breakpoint
CREATE TABLE "home_sections" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "home_sections_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"source" text,
	"category_id" bigint,
	"service_limit" integer,
	"is_active" boolean DEFAULT true NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "home_sections_title_check" CHECK (char_length("home_sections"."title") between 1 and 80),
	CONSTRAINT "home_sections_kind_check" CHECK ("home_sections"."kind" in ('services', 'images')),
	CONSTRAINT "home_sections_source_check" CHECK ("home_sections"."source" in ('manual', 'featured', 'popular', 'newest', 'category')),
	CONSTRAINT "home_sections_service_limit_check" CHECK ("home_sections"."service_limit" is null or "home_sections"."service_limit" between 1 and 24),
	CONSTRAINT "home_sections_images_shape_check" CHECK ("home_sections"."kind" <> 'images' or ("home_sections"."source" is null and "home_sections"."category_id" is null and "home_sections"."service_limit" is null)),
	CONSTRAINT "home_sections_services_shape_check" CHECK ("home_sections"."kind" <> 'services' or ("home_sections"."source" is not null and "home_sections"."service_limit" is not null)),
	CONSTRAINT "home_sections_category_check" CHECK ("home_sections"."category_id" is null or "home_sections"."source" = 'category')
);
--> statement-breakpoint
ALTER TABLE "home_section_images" ADD CONSTRAINT "home_section_images_section_id_home_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."home_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "home_section_images" ADD CONSTRAINT "home_section_images_image_file_id_files_id_fk" FOREIGN KEY ("image_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "home_section_services" ADD CONSTRAINT "home_section_services_section_id_home_sections_id_fk" FOREIGN KEY ("section_id") REFERENCES "public"."home_sections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "home_section_services" ADD CONSTRAINT "home_section_services_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "home_sections" ADD CONSTRAINT "home_sections_category_id_service_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."service_categories"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "home_section_images_section_sort_idx" ON "home_section_images" USING btree ("section_id","sort");--> statement-breakpoint
CREATE INDEX "home_section_images_image_file_id_idx" ON "home_section_images" USING btree ("image_file_id");--> statement-breakpoint
CREATE INDEX "home_section_services_service_id_idx" ON "home_section_services" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "home_sections_active_sort_idx" ON "home_sections" USING btree ("is_active","sort");--> statement-breakpoint
CREATE INDEX "home_sections_category_id_idx" ON "home_sections" USING btree ("category_id");--> statement-breakpoint
INSERT INTO "home_sections" ("title", "kind", "source", "service_limit", "is_active", "sort")
VALUES ('Featured services', 'services', 'featured', 8, true, 1),
       ('Best sellers', 'services', 'popular', 8, true, 2),
       ('New arrivals', 'services', 'newest', 8, true, 3);
