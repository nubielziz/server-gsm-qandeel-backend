# 089: home sections, the rows below the hero of the shop's home page

Status: accepted, 2026-12-04 (the owner's request: staff build the part of the home page below the hero and the brand tiles from sections they manage
in the console, each a row of service cards or a row of promotion pictures). Builds on decisions 035 (routes beyond the map), 039 (English only), 063
and 078 (a stored order saved all or none), 080 (home banners: the picture rule, the link rule, the lock pattern), 082 (a deleted service is archived when
something refers to it), 083 (what "on sale" means), 088 (hidden service types) and feature 22 (public pictures: `PublicImages`). The console's side
(the "Home sections" tab, decision 051) and the shop's side (decision 019) are those repositories' own decisions; the wire contract of the three
repositories is written once and not changed; release order: **this backend first**.

**Context.** The shop's home page below the hero showed fixed content. Staff now decide what it shows: a section has a title and one of two kinds, fixed
when it is created. A `services` section is one row of service cards; where its services come from is its `source`. An `images` section is a row of
promotion pictures, each with a title (its alt text) and an optional link, like a home banner. At most 12 sections exist, so the page stays light and the
console list needs no paging.

## The rules

1. **Three tables** (storefront module, migration `0081_home_sections`, `additionalTables`; additive, no other table, cache key, queue or search
   document is touched, and the API of the release before never reads them):
   - `home_sections`: `id`, `title` (1 to 80), `kind` (`services` or `images`), `source` (null for `images`, else `manual`, `featured`, `popular`, `newest`
     or `category`), `category_id` (`service_categories`, `ON DELETE SET NULL`), `service_limit` (null for `images`, else 1 to 24), `is_active` (default
     true), `sort`, `created_at`, `updated_at`; indexes `(is_active, sort)` and `category_id`. CHECK constraints repeat the shape: an `images` row has no
     source, group or limit; a `services` row has a source and a limit; a group goes only with the source `category` (null is allowed, see rule 6).
   - `home_section_services`: the picks of a `manual` section. A surrogate `id` and a unique `(section_id, service_id)` (`home_section_services_uq`),
     because a schema test forbids composite primary keys; `sort`; both foreign keys `ON DELETE CASCADE` (a deleted section or service takes its picks).
   - `home_section_images`: the pictures of an `images` section. `image_file_id` (`files`, `NOT NULL`, `ON DELETE restrict`), `image_width`,
     `image_height`, `title` (1 to 120), `link_url` (null or 1 to 500), `sort`; indexes `(section_id, sort)` and `image_file_id`; the section's foreign
     key cascades.
2. **Nine admin routes and one public route beyond the map** (`scripts/map-additions/89-home-sections.mjs`, spec `B-TBD home-sections`, stage 89, one row
   per route and `successStatus` on every admin route; not a CRUD row, because `storefront:*` would ask `storefront:delete` for the delete and the contract
   says `storefront:update`):

   | Route | Permission | Answer |
   |---|---|---|
   | `GET /admin/home-sections` | `storefront:read` | `200`, the rows, `x-total-count`; filter `isActive`; sorts `sort`, `id`; default `sort`, then `id` |
   | `POST /admin/home-sections` | `storefront:create` | `201`; JSON `{ title, kind, source?, categoryId?, serviceLimit?, serviceIds? }`; active and last |
   | `PATCH /admin/home-sections/:id` | `storefront:update` | `200`; JSON `{ title?, source?, categoryId?, serviceLimit?, serviceIds?, isActive? }`, at least one key |
   | `DELETE /admin/home-sections/:id` | `storefront:update` | `204` (`404` when unknown) |
   | `POST /admin/home-sections/order` | `storefront:update` | `200 { updated }`; JSON `{ ids }` |
   | `POST /admin/home-sections/:id/images` | `storefront:update` | `201` the whole section; multipart `file`, `title`, optional `linkUrl` |
   | `PATCH /admin/home-sections/:id/images/:imageId` | `storefront:update` | `200` the whole section; JSON `{ title?, linkUrl? }`, at least one key |
   | `DELETE /admin/home-sections/:id/images/:imageId` | `storefront:update` | `204` |
   | `POST /admin/home-sections/:id/images/order` | `storefront:update` | `200 { updated }`; JSON `{ ids }` |
   | `GET /store/v1/home-sections` | public | `200 { sections: [...] }`, query `currency` only |

   The wire row `HomeSection` is `{ id, title, kind, source, categoryId, categoryName, serviceLimit, isActive, sort, services, images, createdAt,
   updatedAt }`; a pick is `{ id, name, type, categoryName, onSale }` and a picture `{ id, title, linkUrl, imageUrl, imageWidth, imageHeight }`, with
   `imageUrl` = `/store/v1/media/<sha256>.<ext>` (`PublicImages.urlsOf`).
3. **Create** (`domain/home-section.ts`, `planSection`, one pure function with a spec). A new section is active and goes last (`sort` = largest + 1). The
   order of refusals is: too many sections (create only), title, kind, then the fields; a refusal is `422 VALIDATION_FAILED` on the named field.
   - Title: trimmed, 1 to 80, one line.
   - `kind: 'services'`: `source` defaults to `manual`, `serviceLimit` to 8 (1 to 24); `categoryId` is required for `category` and refused for any other
     source (`not_allowed`); `serviceIds` is allowed only for `manual`.
   - `kind: 'images'`: `source`, `categoryId`, `serviceLimit` and `serviceIds` are refused (`not_allowed`).
   - With 12 sections: `title`, code `too_many`, "The home page holds at most 12 sections. Delete one first."
4. **Change.** `kind` never changes: the `PATCH` body is `.strict()`, so a `kind` key is a `422` on `kind` (`unrecognized_keys`) whatever its value. A section
   of kind `images` accepts only `title` and `isActive`. The rules of create hold for the section **as it will be after the change**: moving `source` to
   `category` needs a `categoryId` in the same request; moving away from `category` clears the stored group; `serviceIds` is refused unless the source after
   the change is `manual`; `categoryId: null` is refused while the source is `category`. **Moving away from `manual` keeps the stored picks**; they come back
   when staff choose `manual` again. A `PATCH` whose every key is what the section already has writes nothing and no audit row (decision 074).
5. **`serviceIds` replaces the whole list**, in the order sent: at most 24 (`too_many`), no repeats ("Pick a service only once.", `duplicate`), each an
   existing service that is not archived ("Service 31 does not exist.", `not_found`, naming the first bad id in the order sent). A service that is not on
   sale may be picked; the shop leaves it out until it is on sale, and the console shows it as not on sale. The same ids in another order are an edit.
6. **Groups and services that go away.** `categoryId` must be an existing group ("Choose a group that exists.", `not_found`). A deleted group sets
   `category_id` to null: the section keeps `source: 'category'`, can still be renamed or switched, and shows nothing in the shop. A deleted service takes
   its pick with it (the cascade). A service the catalog **archived** instead (decision 082: a shop page refers to it, so delete archives it) keeps its
   stored pick row, but it is a deleted service for staff: the console no longer lists it, the shop never shows it, it cannot be picked again, and the next
   save of the picks drops the stored row.
7. **At most 12 sections, and "last" is exact.** Create, delete and order take the set lock first, `pg_advisory_xact_lock(hashtextextended('home-sections',
   0))`; the create counts the rows and takes `sort` = largest + 1 under it. Two creations at once never take the same place, and of two at the twelfth place
   only one wins. The order takes the set lock, then locks every section `FOR UPDATE` in id order, then judges.
8. **The order is all or none** (decision 080, rule 6, for sections and for the pictures of one section). `ids` must be exactly the ids of every section
   (every picture of the section) once; the positions become 1, 2, 3 in that order. Anything else is `422` on `ids`, code `stale`, "The sections changed
   meanwhile. Reload and try again." (pictures: "The pictures changed meanwhile. Reload and try again."), and nothing is written. `updated` counts the rows
   whose position changed. An empty list is `stale` when rows exist and `{ updated: 0 }` when none do. Lock order everywhere: the set lock, then rows in id
   order. `PATCH` locks its own section; a picture write locks its section row first and the picture order then locks the pictures in id order, so no cycle
   forms.
9. **Pictures** (routes 6 to 9) only on a section of kind `images`: on another kind the upload is `422` on `file`, code `wrong_kind`; the three other routes
   answer `404 NOT_FOUND`, which they also answer for a picture of another section or an unknown id. The file rule is the banner's: `PublicImages.store`
   with `minSide` 400 (JPEG, PNG or WebP, at most 2 MiB, 4096 px, cleaned, stored once under its SHA-256), the same refusals on `file` (`413` over 2 MiB),
   the banner's link rule (`parseBannerLink`, decision 080 rule 3: `null`, empty or blank is no link; a site path or an `https://` address; `422` on
   `linkUrl` otherwise), the title 1 to 120. With 6 pictures already: `422` on `file`, code `too_many`, and the file is not stored. A new picture goes
   last. A removed picture, and every picture of a deleted section, leaves its file (content-addressed, it may be shared); the file janitor
   (`unreferenced()`) counts `home_section_images` as a reference, so a section picture's file is never purged while a row uses it.
10. **Audit** (entity `home_section`, added to `AUDIT_ENTITY_TYPES`): `created home section` (`after`: title, kind, source, group, limit, switch and, when there
    are any, the pick ids), `edited home section` (`before` and `after` of the same), `turned on home section` and `turned off home section` (a `PATCH` that changes the switch
    and another field writes two rows), `deleted home section` (`before` also holds the number of pictures and the position), one `changed the order of`
    per order call (label `N home sections`, `before`/`after` `{ sections, changed, sorts }` with the moved sections as `Title (#id)`, the first 200, like
    decision 078), and for the pictures `added picture to home section`, `edited picture of home section`, `removed picture from home section` and
    `changed the order of the pictures of home section` (label: the section's title).
11. **Uploads are read only with a live staff session.** `/admin/home-sections/:id/images` is in `MULTIPART_ROUTES` (decision 080 rule 8): the
    `upload-session` stage answers `401` before the body is buffered; the per-IP `upload` limiter counts the large body.
12. **The public read** (`PublicHomeSectionsService.read`, on `PublicContentController`). `GET /store/v1/home-sections?currency=USD` answers the **active**
    sections in `sort`, then `id` order, with `Cache-Control: public, max-age=30`; an empty list is a valid answer. Nothing is cached in Redis (the browser,
    the proxy and the shop's own cache hold it). Each section is `{ id, title, kind, source, category, services, images }`; `category` is
    `{ id, slug, name }` for a `category` section (the first card's `category`), else null; a picture is `{ id, title, linkUrl, imageUrl, width, height }`.
    - **Cards are the cards of `GET /store/v1/services`, byte for byte.** `StorefrontCatalogService` builds them: an automatic source calls its `list` with
      the query the shop's own list would send, `featured=true`, `_sort=popular&_order=desc`, `_sort=listedAt&_order=desc` or `categoryId`, with `_start=0` and
      `_end=serviceLimit`, as an internal caller (no visitor is counted); `manual` calls `cardsOf` with the picks in staff's order and slices to the limit
      after skipping what cannot be shown (the limit counts the cards shown). Every card is a service the shop can sell now (decision 083), priced for the
      retail group, whose type is on show (decision 088).
    - **One context per request.** The retail group, the pricing context and the hidden types are read once, not once per section. The context also judges
      `currency`: one the shop does not offer is `422` on `currency`, code `not_offered`, as on the service list. No tax is added (no buyer country), as on the
      home page today. The query has no other parameter.
    - **No retail group**: nothing can be priced, so every `services` section is left out; the `images` sections still show, and `currency` is not judged.
    - A `services` section with no card and an `images` section with no picture are left out of the answer.
13. **The admin `onSale` mark** of a pick is `StorefrontServices.briefs` (name, type, group, archived) plus `StorefrontQuotes.onSale` for the retail group,
    minus the hidden types: one query per kind of data whatever the number of sections. The catalog's public service gained `briefs` and `categoryNames`
    (`ServiceBrief` is exported from the catalog module); `StorefrontCatalogService` gained `cardsOf` and `list` takes `options.context`. The storefront
    reads the catalog only through these public services (decision 016), never its tables.
14. **Three sections exist from the start.** The migration's last statement inserts three active sections, so the home page is not empty the day this
    ships: "Featured services" (`featured`, 8, position 1), "Best sellers" (`popular`, 8, position 2), "New arrivals" (`newest`, 8, position 3). Staff
    change or delete them like any other. They are data, not code: a test database truncated by `resetDb` has none, and the integration tests insert them
    again from the migration's own statement where a test needs them.

## Consequences

- New: `domain/home-section.ts`, `contracts/home-sections.contracts.ts`, `controllers/home-sections.controller.ts` (admin),
  `application/home-section-admin.service.ts`, `application/public-home-sections.service.ts`, `infra/home-section.repository.ts`, the public route on
  `PublicContentController` (`homeSectionList`), the three tables in `db/schema.ts`.
- Changed: the catalog's `StorefrontServices` (`briefs`, `categoryNames`) and its repository; `StorefrontCatalogService` (`cardsOf`, `options.context`);
  `FileRepository.unreferenced()`; `AUDIT_ENTITY_TYPES`; `MULTIPART_ROUTES`; `scripts/module-map.mjs` (`additionalTables`).
- Tests: `test/unit/modules/storefront/domain/home-section.spec.ts` (the rules, the order check), `test/integration/storefront/home-sections.test.ts` (every
  route, each refusal, the limits, concurrent creations, orders and uploads, the audit rows, the permissions and the public read), the janitor's case in
  `test/integration/platform/upload-janitor.test.ts`, the route lists in `test/unit/common/multipart.spec.ts` and
  `test/unit/modules/identity/security/upload-session.hook.spec.ts`, and the harvested fixture `GET_admin_home_sections.json`. The integration tests were
  written and not run by their author; the repository's CI runs them (the owner's order).
- The OpenAPI document, the contract documents, the route manifest, the slices and the coverage report are regenerated; the console extract and the
  harvested fixture are the lead's to refresh at merge, once the console's tab is on its main checkout.

**Open.** (1) The upload's request is a `FormData`, which the contract extractor cannot see as a typed body: after the extract it needs an allowlist entry
like `POST /admin/service-listings/:id/image` (B184); its record is B289 (`docs/contract/lead-decisions.json`). (2) The stored file of a removed picture or section is never removed (a purge job of unreferenced public pictures is out of
scope, as for banners). (3) The `category` source reads the shop list with the sort `group` of decision 090 (merged the same day): the staff's order inside the
group. (4) The `popular` order among services
with equal sales is whatever the list returns. (5) The shop caches the answer under its own tag; the console's change shows after the cache lifetime or an
explicit revalidation, which is the shop's decision.
