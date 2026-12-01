-- Home banners (backend decision 080). The owner's order of 2026-12-01: staff upload the pictures that slide in the hero of the shop's
-- home page from the console. One new table, written as drizzle-kit generated it (the foreign key to files is restrict: a banner's picture
-- file is never deleted while a banner uses it); no other table, row, cache key or search document is touched, and the API of the release
-- before never reads the new table.
CREATE TABLE "home_banners" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "home_banners_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"image_file_id" bigint NOT NULL,
	"image_width" integer NOT NULL,
	"image_height" integer NOT NULL,
	"title" text NOT NULL,
	"link_url" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "home_banners_title_check" CHECK (char_length("home_banners"."title") between 1 and 120),
	CONSTRAINT "home_banners_link_url_check" CHECK ("home_banners"."link_url" is null or char_length("home_banners"."link_url") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "home_banners" ADD CONSTRAINT "home_banners_image_file_id_files_id_fk" FOREIGN KEY ("image_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "home_banners_active_sort_idx" ON "home_banners" USING btree ("is_active","sort");--> statement-breakpoint
CREATE INDEX "home_banners_image_file_id_idx" ON "home_banners" USING btree ("image_file_id");