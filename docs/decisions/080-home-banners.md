# 080: home banners, the pictures that slide in the hero of the shop's home page

Status: accepted, 2026-12-01 (the owner's request: redesign the shop home hero and add a system in the admin console to upload the pictures that
slide in the middle of the hero). Builds on decisions 035 (routes beyond the map), 039 (English only), 063 and 078 (a stored order saved all or
none) and feature 22 (public pictures: `PublicImages`). The console's side (the "Home banners" tab of Shop content) and the shop's side (the hero
and `listHomeBanners`) are those repositories' own decisions; release order: **this backend first**.

**Context.** The shop's home hero showed fixed content. Staff now upload the pictures from the console: a picture, a title (also its alt text), an
optional link, a switch and a position. At most 12 banners exist, so the slider stays light and the console list needs no paging.

## The rules

1. **A table: `home_banners`** (storefront module, migration `0075_home_banners`, `additionalTables`): `id`, `image_file_id` (a `files` row, `NOT
   NULL`, `ON DELETE restrict`), `image_width` and `image_height` (pixels, read when the picture was stored), `title` (1 to 120, the check
   `home_banners_title_check`), `link_url` (null or 1 to 500, `home_banners_link_url_check`), `is_active` (default true), `sort` (default 0),
   `created_at`, `updated_at`; indexes `(is_active, sort)` and `image_file_id`. Additive; no other table, cache key, queue or search document.
2. **Seven routes beyond the map** (`scripts/map-additions/80-home-banners.mjs`, spec `B-TBD home-banners`, stage 80, one row per route and
   `successStatus` on every admin route; not a CRUD row, because `storefront:*` would ask `storefront:delete` for the delete and the contract says
   `storefront:update`):

   | Route | Permission | Answer |
   |---|---|---|
   | `GET /admin/home-banners` | `storefront:read` | `200`, the rows, `x-total-count`; filter `isActive`; default `sort` ascending, then `id` |
   | `POST /admin/home-banners` | `storefront:create` | `201`; multipart `file`, `title`, optional `linkUrl`; active and last |
   | `PATCH /admin/home-banners/:id` | `storefront:update` | `200`; JSON `{ title?, linkUrl?, isActive? }`, at least one key |
   | `POST /admin/home-banners/:id/image` | `storefront:update` | `200`; multipart `file`; replaces the picture |
   | `DELETE /admin/home-banners/:id` | `storefront:update` | `204` (`404` when unknown) |
   | `POST /admin/home-banners/order` | `storefront:update` | `200 { updated }`; JSON `{ ids }` |
   | `GET /store/v1/home-banners` | public | `200 { banners: [{ id, title, linkUrl, imageUrl, width, height }] }` |

   The wire row `HomeBanner` is `{ id, title, linkUrl, imageUrl, imageWidth, imageHeight, isActive, sort, createdAt, updatedAt }`; `imageUrl` is
   `/store/v1/media/<sha256>.<ext>` (`PublicImages.urlsOf`).
3. **The link** (`domain/home-banner.ts`, `parseBannerLink`, one pure function with a spec): `null`, absent, empty or blank is no link. Otherwise at most
   500 characters, no whitespace and no control character, and either a **site path** (`/` and then not `/` or `\`: a browser reads `/\host` as
   `//host`) or an **absolute `https://` address** with a host and no `user@` part (and no backslash, which a browser reads as `/`). Refused with
   `422` on `linkUrl`: `javascript:`, `data:`, `http:`, `//host`, `/\host`, credentials, spaces, anything else. The text is trimmed; an empty text from a
   multipart field or JSON is `null`; in the `PATCH`, `null` or an empty text removes the link.
4. **The picture** is `PublicImages.store` with `minSide` 400 (JPEG, PNG or WebP, at most 2 MiB, 4096 px, cleaned, stored once under its SHA-256); the
   refusals are the service picture's (`422` on `file`, `413` over 2 MiB). The console recommends 1400 x 832. The picture is stored first, outside the
   transaction; a replaced or deleted banner leaves its file (content-addressed, it may be shared).
5. **At most 12 banners, and "last" is exact.** `POST` counts the rows once before it stores a picture (a refusal for a full page leaves no file) and
   again **under the set lock**: `pg_advisory_xact_lock(hashtextextended('home-banners', 0))`, taken first by the create, the delete and the order.
   The insert takes `sort` = largest + 1 in the same statement. Two creations at once never take the same place, and of two at the eleventh
   place only one wins. The refusal is `422` on `file`, code `too_many`, "The home page already has 12 banners. Delete one first."
6. **The order is all or none.** `ids` must be exactly the ids of all banners, each once; the positions become 1, 2, 3 in that order. The order takes
   the set lock, then locks every banner `FOR UPDATE` in id order, then judges: a list that is not that set (a banner added or deleted since the
   console loaded, a repeated or unknown id, a missing one) is `422` on `ids`, code `stale`, "The banners changed meanwhile. Reload and try again.",
   and nothing is written. The positions that differ are written in one statement; `updated` counts them (a banner already at its position is
   neither written nor counted). Lock order everywhere: the set lock, then rows in id order; `PATCH` and the picture replacement take only their row,
   so no cycle forms.
7. **Audit** (entity `home_banner`, added to `AUDIT_ENTITY_TYPES`): `created home banner`, `edited home banner` (title or link: `before`/`after`),
   `turned on home banner` and `turned off home banner`, `replaced image of home banner` (the old and the new picture name, size in pixels), `deleted
   home banner`, and one `changed the order of` per order call (label `N home banners`, `before`/`after` `{ banners, changed, sorts }` with the
   moved banners as `Title (#id)`, the first 200, like decision 078). A `PATCH` whose every key is what the banner already has writes nothing and
   no audit row (decision 074).
8. **Uploads are read only with a live staff session.** `/admin/home-banners` and `/admin/home-banners/:id/image` are in `MULTIPART_ROUTES`; the
   `upload-session` stage reads the route's contract (`staff-permission`) and answers `401` before the body is buffered; the per-IP `upload` limiter
   counts the large body like the service picture's. No per-route byte bound beyond the 2 MiB of `PublicImages` (as for the service picture).
9. **The public route** answers the active banners in `sort`, then `id` order with `Cache-Control: public, max-age=30`; an empty list is a valid
   answer. It reads Postgres on every request (no Redis key; the browser, the proxy and the shop's own cache hold it for the 30 seconds).

## Consequences

- New: `domain/home-banner.ts`, `contracts/home-banners.contracts.ts`, `controllers/home-banners.controller.ts` (admin), the public route on
  `PublicContentController` and `PublicContentService.homeBanners`, `application/home-banner-admin.service.ts`, `infra/home-banner.repository.ts`.
- Tests: `test/unit/modules/storefront/domain/home-banner.spec.ts` (the link rule, the order check), `test/integration/storefront/home-banners.test.ts`
  (every route, each refusal, the limit, two creations at once, two orders at once, an order against a delete, the audit, the permissions, the public
  list), and the route lists in `test/unit/common/multipart.spec.ts` and `test/unit/modules/identity/security/upload-session.hook.spec.ts`.
- The OpenAPI document, the contract documents, the route manifest, the slices and the coverage report are regenerated; the console extract and the
  harvested fixtures are the lead's to regenerate at merge, once the console's tab is on its main checkout.

**Open.** (1) The console builds a `FormData` for the two uploads, which the contract extractor cannot see as a typed body: after the extract, the two
requests need allowlist entries like `POST /admin/service-listings/:id/image` (B184). (2) The stored file of a deleted or replaced banner is never
removed (a purge job of unreferenced public pictures is out of scope, as for service pictures). (3) The shop caches the list under its own tag; the
console's change shows after its cache lifetime or an explicit revalidation, which is the shop's decision.
