# Storefront & content module (`storefront`)

Map domain H. The content of the public storefront: service listings, content pages, help articles and legal documents.

Layout, boundaries and the request pipeline: `docs/ARCHITECTURE.md` §§ 2-3 and decision 016. Every route is a zod contract (decision 008); how to add one: `CONTRIBUTING.md`.

Decisions that shape this module: 022 caching, 034 Turnstile, 038 search on Typesense, 068 the landing pages are retired, 070 order forms draw only the custom fields, 073 IMEI is a field type, 080 the home page banners, 089 the home page sections. Common to all modules: 008 route contracts, 016 layout and boundaries, 027 database conventions.

## Status

Built: the public catalog (feature 14a, storefront-checkout: 3 of the 6 storefront routes `GET /store/v1/config`,
`GET /store/v1/services`, `GET /store/v1/services/:slug`) and the admin and content parts (feature 15: the admin routes of the
listings, content pages, help articles and legal documents and the three public content routes, 20 routes), with the one demo seed
(`scripts/seed/storefront.ts`); the page generator of feature 19 (`POST /admin/content-pages/generate`) was retired by decision 068. Feature 16 built
`PATCH /admin/storefront/settings` (below). Feature 22 (the storefront catalog backend) added the listing content editor, the
catalog filters and sorts, `GET /store/v1/categories`, the availability flag, the popularity job, the public page list, the slug
alternates (removed by feature 30), the help vote and the service picture (upload, removal, `imageUrl`; section "Feature 22" below).

Feature 30 (English only, decision 039, B224) made the listings and the catalog English only: a service has one listing, a slug is
unique for the site, no listing or catalog route takes or answers a language, and the old addresses of content that existed only in
another language are answered by `GET /store/v1/legacy-slugs/:kind/:slug` (section "Feature 30: old addresses" below). The same feature
made pages, help articles and legal documents English only (migration 0037): a page slug is unique for the site, no page or article
has a language, and `legal_documents.locale` stays only as an archive tag (section "Legal documents: the one exception" below).

Decision 080 added the home page banners: the pictures that slide in the shop's hero, uploaded from the console's "Home banners" tab
(`/admin/home-banners`, the public `GET /store/v1/home-banners`; section "Home banners" below).

Decision 089 added the home page sections: the rows below the hero, each a row of service cards (picked by staff, featured, best sellers, newest, or one
group) or a row of promotion pictures, built in the console's "Home sections" tab (`/admin/home-sections`, the public `GET /store/v1/home-sections`; section
"Home sections" below).

Feature 29 (decision 038) added the English search: `GET /store/v1/search/suggest`, `GET /store/v1/search`, the engine path of
`GET /store/v1/services?q=` and the console's `/admin/search/*` tools; everything of it is in `search/` (its own README) and section
"Feature 29: search" below.

Layout: `contracts/` (one file per route group, `shared.ts` for the field schemas), `controllers/` (thin), `application/` (one
service per group, `storefront-catalog.service.ts`, `storefront-quotes.ts`, `storefront-policies.ts`, `legal-documents.ts`,
`public-content.service.ts`), `domain/` (pure rules with specs: the retail price arithmetic, slugs, listing locks and floors, legal
types, the derived help slug), `infra/` (Drizzle queries; `foreign-reads.repository.ts` holds the only reads of other modules'
tables).

### The public catalog (feature 14a)

- **What is public** (`application/storefront-catalog.service.ts`): a listing is public only when `is_listed` is on AND its service is
  one the catalog says the retail group may buy (live, `active`, in an active category whose allowed groups are empty or include the
  retail group: catalog's `StorefrontServices`, the merchant catalog's visibility rule, catalog-3) AND it has a shop price (decision 083:
  the price staff typed for the retail group, else its effective cost; never the B2B base price; a service with neither is not sold). `StorefrontQuotes.listedSellable` is the one rule behind the list, the page and the checkout:
  sellable for the retail group AND its one `service_listings` row with `is_listed` on, so an unlisted service cannot be
  bought by guessing its id. The search asks the same `listedServiceIds`, so what it shows and what can be bought agree. The list's total is exact (the sellable ids go into the SQL). Nothing staff-only is ever sent: no cost, supplier, floor,
  `locked` flag or supplier field name.
- **The price** (`application/storefront-quotes.ts`, `domain/retail-quote.ts`): the shop price of `RetailQuote.shopPrice` (the retail price
  staff typed for the `b2c_retail` group, else the effective cost, decision 083), lifted to the storefront floor, as net USD. The floor is the one catalog's `RetailPrices.quotes` works out, the effective
  cost (catalog-12, b2c-7, decision 081: no 1.10 x base price and no minimum profit): the same function the console's listing admin
  shows, so the console, the public list, the service page and the checkout never disagree. Tax is the window of the buyer's country
  at the moment (`StorefrontMoney.taxInForce`, rounded half up to cents like the demo's `taxFor`; no country or no window means no
  tax); the buyer's currency is converted with the currency's `rate_to_base` and its markup, `rate x (1 + markup / 100)` with 8
  decimals (this is the rate a checkout locks); gross and tax are converted and rounded to the currency's decimals and net is what is
  left, so the three add up. Charm rounding is not applied: a session locks USD amounts and the rate, and the charged amount's
  rounding belongs to feature 16.
- **Price protection** (user rule 9): the merchant lists remember the last price shown to a merchant in `listed_prices`, which is
  keyed by merchant and service. A storefront visitor has no merchant, so the public lists write nothing there; the same guarantee
  (what the buyer saw is what is charged) is kept by the checkout session, which locks the net, the tax rate and the exchange rate
  at the moment it opens and never recomputes them, and by `StorefrontQuotes`, which prices the list, the page and the session.
- **Wire** (money is 4-decimal text): the list row is `{ id (the service id), slug, title, summary, brand, network, country,
  isFeatured, type, deliveryTime, price: { currency, fxRate, net, tax, gross, taxRate, taxCountry } }`; the page adds
  `descriptionMd, etaText, requirementsMd, seoTitle, seoDescription, quantity { min, max, options }, fields [{ key, label, fieldType,
  options, required, isMainInput }], faqs [{ question, answerMd }]` (the published help articles linked to the service). `fields` is
  every field of the service in form order (decision 070: the order form draws only these; on an IMEI service the main input is typed into
  the one with `isMainInput`, which is no longer left out). `fieldType` is a value of the catalog's `SERVICE_FIELD_TYPES`: `text`, `number`,
  `select`, `textarea`, `imei` (decision 073: one IMEI, 15 digits with Luhn, checked at the checkout) or one of the check types of decision
  076 (`imei_bulk`: 1 to 30 IMEIs, one order; `imeisv`, `serial`, `iccid`, `eid`, `meid`, `ecid`, `mac_address`, `mi_lock_code`,
  `box_sn`), each judged at the checkout by the orders module's `FIELD_TYPE_RULES`.
  The list is the simple-rest dialect (`_start`, `_end` up to 100 rows, `_sort` featured|sort|title, default featured first, then
  `sort`, then title; filters `brand`, `network`, `country` (case-insensitive), `featured`; `locale` is an unknown parameter (422); `q` over
  title, summary, brand and network) with `x-total-count`; the buyer's `buyerCountry`, `region` and `currency` are extra query
  parameters. `GET /store/v1/config` answers the offered currencies with their locked rate, the tax windows in force, the active
  B2C payment gateways (`code`, `name`, `supports3ds`), the two policy switches and the current legal documents. The three
  answers carry `Cache-Control: public, max-age=30`; nothing is cached server side.
- **Policies** (`application/storefront-policies.ts`): `guestCheckout` and `withdrawalWaiver` are flat keys of the
  `settings` table (RULES settings 5; feature 16 builds the route that writes them), read through the platform's `SettingsService`;
  a key that is unset or not a boolean means on.
- **Legal documents** (`application/legal-documents.ts`): the one read of the version in force. `CurrentLegalDocuments.current(db,
  type)` is the current version of a document (what a consent records); `currentWithBody` is the same version with its text (the
  public page route, 404 otherwise); `find` reads a version by id (a retired version too); `listCurrent` feeds the storefront config. The console's Legal page publishes into the same
  `is_current` flag, so a consent always references the version the console shows as current.

- **Policies** (feature 16, `PATCH /admin/storefront/settings`, permission `settings:storefront`): `StorefrontSettingsService` writes the five policy keys of the console's Policies tab as flat keys of the settings table: the switches `guestCheckout`, `require3ds`,
  `withdrawalWaiver`, `autoRefundFailed` (JSON booleans) and the number `refundHoursBeforeDispatch` (0 to 72). Any other key or a value that does not fit is
  `422` on that key (`This is not a storefront setting.`), and one bad key writes none. Every changed key writes its own audit row in the demo's words (`turned on policy`, `turned off policy`, `changed policy`, entity type `setting`, the row label as `entityLabel`);
  an unchanged value writes nothing. The answer is the policies that have a value after the change, the same ones `GET /admin/settings` shows; the settings snapshot is cleared after the commit. The checkout reads `guestCheckout` and `withdrawalWaiver`
  through `StorefrontPolicies`, and `POST .../pay` reads `require3ds`, so a change reaches them at once. **A `require3ds` change should also flip the risk rule of that name: that rule belongs to the risk feature (18) and plugs in right after the write in `StorefrontSettingsService.update`.** Sending `require3ds` also needs `risk:*` (decision 046).
  `StorefrontPolicies.autoRefundFailed` reads `autoRefundFailed` for the order engine (a supplier-rejected storefront order is refunded by the system while it is on, which is the default; off, the rejection opens a refund request for staff). The other policy key (`refundHoursBeforeDispatch`) is stored here and read by the feature that uses it (the self-cancel window).

## Public API (`index.ts`)

`StorefrontQuotes` (retail group, buyer context, priced services, the amounts of a purchase), `CurrentLegalDocuments` (with
the one `LegalDocumentRef`), `StorefrontPolicies`, `inCurrency`, the request schemas `zCountryCode`,
`zCurrencyCode`, `LEGAL_DOCUMENT_TYPES`, `LEGAL_TYPE_LABEL`, and the modules: `StorefrontModule` (global, no connection
needed; it provides `CurrentLegalDocuments` and imports `StorefrontPublicModule`), `StorefrontPublicModule` (the public catalog
routes; it needs the database) and `StorefrontContentModule` (the admin and public content routes; it needs the database, so a test
app built without one leaves it out, like `CatalogAdminModule`). Other modules import only `src/modules/storefront/index.ts` (lint
rule `gsm/module-boundaries`); the customers module prices and locks a checkout session with these.

Cross-module calls: catalog's `RetailPrices` (the shop price, the storefront floor, the service lock; the console's listings and
the public prices both use it), `StorefrontServices`, `CatalogPriceVersion`, money's `StorefrontMoney`, platform's `AuditService`
and `SettingsService`, identity's `CurrentStaff`. The reads of `services`, `service_categories`, `client_groups`, `orders` and
`consent_records` are plain selects in one file with a note (`infra/foreign-reads.repository.ts`); the retail price is only
read and written through `RetailPrices`.

## Owned tables

Only this module reads and writes these tables (`scripts/module-map.mjs`); other modules call its public service. Schema: `db/schema.ts`.

| Table | What it holds |
|---|---|
| `service_listings` | The public service page in the storefront, one per service: title, slug (unique for the site), content, SEO fields and the facts of the service (brand, carrier, country, featured, position); `listed_at`, `sales_30d` (job only) and `image_file_id` (feature 22). The map's `locale` column is dropped (feature 30, migration 0036). |
| `content_pages` | Static pages and the blog (`kind` `static` or `blog`, the check `content_pages_kind_check`; the five landing kinds were retired by decision 068); the slug is unique for the site. `template_params` is unused since the generator went. The map's `locale` column is dropped (feature 30, migration 0037). |
| `help_articles` | The help centre and FAQ; an article can be linked to a service. The map's `locale` column is dropped (feature 30, migration 0037). |
| `legal_documents` | Terms, privacy, refund and cookie documents, with archived versions. `locale` stays as an archive tag (feature 30, section "Legal documents: the one exception"). |
| `home_banners` | The pictures of the home page's hero slider: picture, title, link, switch and position (decision 080, migration 0075; section "Home banners"). |
| `home_sections` | The rows of the home page below the hero: title, kind (`services` or `images`), source, group, limit, switch and position (decision 089, migration 0081; section "Home sections"). |
| `home_section_services` | The services staff picked for a `manual` section, in order; a service is picked once per section; deleted with the section or the service (decision 089). |
| `home_section_images` | The pictures of a section of kind `images`: picture, size, title, link and position; at most 6 per section (decision 089). |

## Routes

25 endpoints (admin 19, store 6). Source: `docs/slices/storefront.json`. Built by feature 15: the 20 below; built by feature 14a:
`GET /store/v1/config`, `GET /store/v1/services`, `GET /store/v1/services/:slug` (described above); built by feature 19:
`POST /admin/content-pages/generate` was retired by decision 068 (section "Landing pages, retired"). Not built: `PATCH /admin/storefront/settings` (16).

### Admin console (17 of 19, plus the two picture routes of feature 22)

| Route | Permission | What it does |
|---|---|---|
| `GET /admin/service-listings` | `storefront:read` | Listings with the service join, the typed retail price with `retailPriceSource` (`manual`, or `null`: the shop sells at the cost, decision 083), storefront floor, margin, 30-day storefront sales (`orders30d`, `revenue30d`: the non-rejected orders of the shop's door, `orders.source = 'store'`, whatever rank the buyer holds now, decision 064), the lock and the content fields (no Markdown bodies); filters `isListed`, `locked`, `isFeatured`; sorts include `listedAt`, `sort`. |
| `GET /admin/service-listings/:id` | `storefront:read` | One listing with `descriptionMd` and `requirementsMd`. |
| `POST /admin/service-listings` | `storefront:create` | A service on the storefront, not on the site yet, with optional content (`LISTING_EXISTS`: the service already has a listing, or the slug is taken; `LISTING_LOCKED`). |
| `PATCH /admin/service-listings/:id` | `storefront:update` | The "On the site" switch, the retail price (floor 422, `SERVICE_DISABLED`, `LISTING_LOCKED`; the floor is `0.0001` while the service is on clearance, decision 083; `retailPrice: null` removes the typed price, so the shop sells at the cost again, audited `changed retail price of`; nothing typed: nothing changes) and the content: title, slug (`LISTING_EXISTS` on `slug`), summary, description, requirements, delivery note, SEO, brand, carrier, country, featured, position. Switching on also needs `storefront:publish`; `retailPrice` also needs `pricing:update` (decision 046). An `isListed` equal to what the listing holds writes nothing for the switch (decision 074: no audit row, `listedAt` kept, no search signal of its own); the answer is still `200`. |
| `POST /admin/service-listings/:id/image` | `storefront:update` | (22) Multipart part `file`: a JPEG, PNG or WebP of at most 2 MiB, 200 to 4096 px, checked and cleaned by `PublicImages`; becomes the picture of the service. `422` on `file` with the refusal code, `413` over 2 MiB. Audited `uploaded image for`. |
| `DELETE /admin/service-listings/:id/image` | `storefront:update` | (22) Removes the picture of the service (`204`, also when there was none); the file stays. Audited `removed image of`. |
| `GET /admin/content-pages` | `storefront:read` | Static pages and blog posts; filters `kind` (repeatable), `status`; `q` over title and slug. |
| `GET /admin/content-pages/:id` | `storefront:read` | One page. |
| `POST /admin/content-pages` | `storefront:create` | A draft written by the signed-in staff member (`SLUG_TAKEN`). |
| `PATCH /admin/content-pages/:id` | `storefront:update` | Text, slug and SEO; never kind or status. |
| `POST /admin/content-pages/:id/publish` | `storefront:publish` | Publish or hide (`published` boolean). |
| `GET /admin/help-articles` | `storefront:read` | Articles with votes; filters `isPublished`, `category`. |
| `GET /admin/help-articles/:id` | `storefront:read` | One article. |
| `POST /admin/help-articles` | `storefront:create` | A new article, last in the order. |
| `PATCH /admin/help-articles/:id` | `storefront:update` | Edit, and the publish switch (`isPublished`, B58). |
| `GET /admin/legal-documents` | `legal:read` | Every version with `acceptedCount`. |
| `GET /admin/legal-documents/:id` | `legal:read` | One version. |
| `POST /admin/legal-documents` | `legal:create` | A draft version (`VERSION_EXISTS`); a version's text is never edited. |
| `POST /admin/legal-documents/:id/publish` | `legal:publish` | Makes a draft the version in force (`ALREADY_CURRENT`, `NOT_A_DRAFT`). |

### Storefront (B2C), public reads (3 of 6, plus the three of feature 22)

| Route | What it does |
|---|---|
| `GET /store/v1/pages/:slug` | A live static page or blog post (`published`, or `noindex` with `noindex: true`), or the legal document in force for the slugs `terms`, `privacy`, `refund`, `cookies` (`kind: legal`, with the version a consent references). A draft is 404. |
| `GET /store/v1/help?q=&category=` | The published articles, in staff order, with the derived slug and the votes. |
| `GET /store/v1/help/:slug` | One published article; only the id at the start of the slug counts. |
| `GET /store/v1/pages?kind=&q=&_sort=` | (22) The live pages without their bodies (`published`, or `noindex` with `noindex: true`); never drafts or legal documents; sorts `publishedAt` (default, newest first), `title`; up to 100 rows. |
| `POST /store/v1/help/:slug/vote` | (22) `{ helpful }` -> `204`; one counted vote per visitor IP and article per day, repeats accepted and ignored with the same `204`; `updatedAt` does not move. |
| `GET /store/v1/categories` | (22) The catalog categories that hold a listed, sellable, priced service, with `serviceCount`, in category order (one name per category since feature 30), at most 2000 (decision 090). |
| `GET /store/v1/legacy-slugs/:kind/:slug` | (30) Where an old address in another language leads now: `{ path, slug }` (section "Feature 30: old addresses"). |

## Rules built

- **Retail price and floor** (b2c-7, catalog-12): `floorPrice` = the effective cost (decision 081; `0.0001` on clearance, decision 083) from `RetailPrices.quotes`, the same function the group-price page uses for its retail row; `service.cost` is
  the effective cost, so cost, `marginPct` and `floorPrice` agree. `retailPrice` is the retail group row of `service_group_prices`
  (it belongs to the service and its one listing). A price of zero or less, or under the floor, is 422 on `retailPrice`.
- **Typed, or the cost** (decision 083): every write goes through catalog's `RetailPrices.set` with the quote read under the service
  lock; the refusals (`LISTING_LOCKED`, the floor) come before the first write and the audit row is `changed retail price of`. Each row
  says `retailPriceSource`: `manual` for a typed price, `null` without one (the shop then sells at the cost). The shop price rules of
  feature 31 (`retailPricing: 'rule'`, `retailPriceRule`, `retailPriceWaiting`) are gone.
- **Locked** (B53): the service's category lists groups and the retail group is not among them ("B2B only ..."), or the service is
  not active ("Service disabled"). Create is 409 `LISTING_LOCKED`; switching a disabled service on is `SERVICE_DISABLED` (checked
  first), a B2B-only one `LISTING_LOCKED`; pricing a locked service is `LISTING_LOCKED`; switching off is always allowed. The SQL
  twin of the rule filters `locked=true|false` (a test keeps the two equal).
- **Locking**: every writer of a listing takes the service row first (`FOR UPDATE` to price or switch, `FOR SHARE` to create), so a
  service delete (archive vs delete) and the group-price replace never interleave with it. An archived service is gone: its
  listings are absent from the lists and 404 on show and change (catalog-3).
- **Slugs**: lower-case words joined by hyphens, at most 120 characters; made from the title with the demo's `slugOf` when not
  typed, refused (not changed) when typed wrongly, 422 on `slug` when the title has no Latin letter or digit. Unique for the site
  (409 `SLUG_TAKEN` for pages, `LISTING_EXISTS` for listings) and checked again from the unique index, so a race answers 409. A
  content page may not use `terms`, `privacy`, `refund` or `cookies`: the public pages route serves the legal documents under them.
- **Pages**: always created as drafts; `published_at` is set from the injected clock on every publish (a page that is already live
  gets the new time) and kept when the page is hidden; hiding sets `draft`. No route sets `noindex`. The admin row carries
  `canonicalUrl` (ANSWERS storefront Q8).
- **Help**: a new article goes last (`sort` = max + 1 in the insert statement). The table has no slug column, so the public slug is
  `<id>-<words of the question>` and only the id counts when it is read back.
- **Legal**: a version's text never changes. Publish swaps the current version of its type in one transaction serialised by an
  advisory lock per type (`ALREADY_CURRENT`, `NOT_A_DRAFT`); `acceptedCount` counts granted consents and is null for a version never
  published. English only: a new version is always `en`, one version is in force per type and it is English (section "Legal
  documents: the one exception").
  
- **Audit** (demo phrases, ANSWERS audit Q3): `created listing for`, `listed on storefront`, `unlisted from storefront`, `changed
  retail price of`, `edited listing of` (entity `listing`); `created page`, `edited page`, `published page`, `unpublished page` (`content_page`);
  `created help article`, `edited help article`, `published help article`, `unpublished help article` (`help_article`);
  `created legal document`, `published legal document` (`legal`, label `Terms of service 3.2`); a row written by the retired generator keeps its audit entry `generated landing pages` (`content_page`).
  **Decision 074:** `PATCH /admin/service-listings/:id` with `isListed` equal to the value the row holds *under the service and listing locks* writes
  no `listed on storefront` / `unlisted from storefront` row (the console once sent the same switch five times), does not touch `listed_at` and
  writes no search signal for it; a request with only that no-op switch tells the audit enforcement so (`AuditService.nothingChanged()`), any
  other key of the request is audited and signalled as before, and the refusals and permission checks are unchanged.
- **Seed** (`scripts/seed/storefront.ts`, last in the order; one seeder, reports in this order): the 14 retail prices, the mock's 14
  listings (ids 1 to 14), the 8 TAC catalogue entries, 6 content pages (static pages and blog posts; the demo's landing pages are not seeded), 12 help articles and 6 legal versions (one
  draft refund policy 1.5). The console's demo file also has an Arabic version of the terms (`lang` `AR`): the seed skips a demo legal row
  whose `lang` is present and not `EN`, so every seeded version is English.

## Feature 22: the storefront catalog backend (`docs/briefs/22-store-catalog.md`)

- **Listing content.** `PATCH /admin/service-listings/:id` and `POST` write the content of a listing: `publicTitle`, `slug`,
  `summary`, `descriptionMd`, `requirementsMd`, `etaText`, `seoTitle`, `seoDescription` and the facts of the service `brand`,
  `carrier`, `country` (upper case), `isFeatured`, `sort`, all on the service's one row (feature 30: before it the facts were copied to
  every language row). Lock order: the service row, then the listing row (the popularity job locks listing rows only, in id order).
  Every refusal is decided before the first write. The audit row
  `edited listing of` keeps the fields that changed; Markdown bodies are recorded as `{ length }`, never as text. Changing the slug
  changes the public address (staff are told in the console).
- **`listed_at`** is the first publication: set by the first switch-on (`coalesce`), never reset by off and on. The migration back-fills
  rows already on the site with `created_at`.
- **Cards** gain `category { id, slug, name }` (`<id>-<words>` from the name), `availability`, `deliveryMinutes`
  (`services.sla_minutes`), `etaText` (the listing's delivery note), `listedAt`. (The service page's `alternates` and the category's
  second name went with feature 30.)
- **Availability** is a flag, never a count: `in_stock` when the available inventory codes cover the smallest order (the smallest pack,
  else `min_qty`), else `on_request`; both can be bought. The SQL test `IN_STOCK_SQL` (catalog, bounded by the smallest order on the
  partial index) is the twin of `coversSmallestOrder`; the `availability` filter narrows the sellable ids in SQL.
- **Filters and sorts** of `GET /store/v1/services`: `type`, `categoryId` (repeatable), `availability`, `minPrice`/`maxPrice`
  (inclusive, against `price.gross` in the chosen currency; `minPrice` above `maxPrice` is 422 on `maxPrice`), sorts `popular`,
  `listedAt`, `price`. A request without a price bound or price sort is one SQL page. One with them reads all matches (at most
  10 000), prices them with `StorefrontQuotes` (so the filtered price is the shown and charged one), filters, sorts by price (stable;
  rows tied on the keys before `price` are re-ordered) and slices the page itself, so `x-total-count` stays exact.
- **The list in group order (decision 090)**: `_sort=group` lists the services group by group, in the order of `GET /store/v1/categories`
  (`service_categories.sort`, then id), then the staff's order inside the group (`services.sort`, then name, as the console's Product /
  Services table), then the id; `desc` reverses the whole sequence; keys after it have no effect. The catalog puts the sellable ids in that
  order (`StorefrontServices.inGroupOrder`) and `listing.repository.ts` positions its rows by it (a join on `unnest($ids::bigint[]) with
  ordinality`, one array parameter), on the plain page and on the priced path; without `group` the queries are the ones of before. With
  `q`, the database fallback orders the matches like any sort; when the engine answers (it has no group order) `listFromEngine` reads the
  best 1000 matches as a price sort does and `applyGroupSort` orders them in code (`x-search-truncated` when more matched). The menu route
  lists up to 2000 groups (`MAX_CATEGORIES`).
- **Popularity** (`jobs/popularity*.ts`): queue `maintenance`, job `storefront_popularity`, scheduler `storefront-popularity`, every 30
  minutes. It stores the non-rejected orders of the last 30 days (every channel, counted by `salesCountsByService` in `infra/foreign-reads.repository.ts`, a documented foreign read: importing the orders barrel from here closed a load-order cycle, decision 032) in
  `service_listings.sales_30d`, in one statement that writes only the rows whose value changed and never moves `updated_at`. The
  shop shows the order only (`_sort=popular`), never the number.
- **Page list, vote.** See the routes above. The vote consumes the limiter `help-vote` first; a refused point does nothing
  and answers `204` like a counted one.
- **Service picture** (slice C). `service_listings.image_file_id` points at a `files` row the platform's `PublicImages` stored
  (`media/<sha256>.<ext>` in the private bucket, owner `staff`). Like the other facts it describes the service: an upload or a removal
  writes the listing row under the service lock and the row's lock.
  `uploadImage` checks the listing, stores the picture outside the transaction (object, then the row; the same bytes are one object and
  one row), then links it. A replaced or removed picture's file stays (content-addressed; another service may show it; a purge job is
  out of scope). The audit rows carry the picture's name (`before`/`after`), its dimensions and size. Rows, cards and the service page
  carry `imageUrl` (`/store/v1/media/<name>` or `null`), read with one batched query per page (`PublicImages.urlsOf`). The bytes are
  served by the platform's `GET /store/v1/media/:name` (platform README).

## Home banners (decision 080)

The pictures that slide in the hero of the shop's home page. Table `home_banners` (migration 0075; `image_file_id` to a `files` row stored by `PublicImages`,
`image_width`, `image_height`, `title` 1 to 120, `link_url`, `is_active`, `sort`). Code: `domain/home-banner.ts`, `contracts/home-banners.contracts.ts`,
`controllers/home-banners.controller.ts`, `application/home-banner-admin.service.ts`, `infra/home-banner.repository.ts`; the public read is
`PublicContentService.homeBanners` on `PublicContentController`.

| Route | Permission | What it does |
|---|---|---|
| `GET /admin/home-banners` | `storefront:read` | Every banner; filter `isActive`; default `sort`, then `id`; `x-total-count`. |
| `POST /admin/home-banners` | `storefront:create` | Multipart `file`, `title`, optional `linkUrl`; active and last. `422` on `file` `too_many` with 12 banners. |
| `PATCH /admin/home-banners/:id` | `storefront:update` | `title`, `linkUrl` (`null` or empty removes it), `isActive`; at least one key. |
| `POST /admin/home-banners/:id/image` | `storefront:update` | Multipart `file`: replaces the picture and its size. |
| `DELETE /admin/home-banners/:id` | `storefront:update` | `204`; the stored file stays. |
| `POST /admin/home-banners/order` | `storefront:update` | `{ ids }` = all banners in the wanted order, positions 1..n; `422` on `ids` `stale` otherwise; `{ updated }`. |
| `GET /store/v1/home-banners` | public | `{ banners: [{ id, title, linkUrl, imageUrl, width, height }] }`, active only, in order; `Cache-Control: public, max-age=30`. |

- **Link rule** (`parseBannerLink`): empty is no link; otherwise at most 500 characters, no whitespace or control character, and a site path (`/` not followed
  by `/` or `\`) or an `https://` address with a host and no credentials; `javascript:`, `data:`, `http:`, `//host` and `/\host` are `422` on `linkUrl`.
- **Picture rule**: `PublicImages.store` with `minSide` 400 (JPEG, PNG, WebP, at most 2 MiB, 4096 px); stored before the transaction; a replaced or deleted
  banner keeps its file. The two upload routes are in `MULTIPART_ROUTES`: a body is read only with a live staff session.
- **Locks**: create, delete and order take `pg_advisory_xact_lock(hashtextextended('home-banners', 0))` first; the order then locks all rows `FOR UPDATE` in id
  order; `PATCH` and the picture replacement lock only their row. So the limit of 12 and "last" (`sort` = max + 1) hold under two creations at once, and
  two orders never mix.
- **Audit** (entity `home_banner`): `created home banner`, `edited home banner`, `turned on home banner`, `turned off home banner`, `replaced image of home banner`,
  `deleted home banner`, `changed the order of`. A `PATCH` that changes nothing writes no row.
- No cache key, queue, job or outbox event: the shop reads the public route on its own cache.

## Home sections (decision 089)

The rows of the shop's home page below the hero and the brand tiles. Tables `home_sections`, `home_section_services` and `home_section_images` (migration
0081, which also inserts three starting sections: "Featured services" (`featured`), "Best sellers" (`popular`) and "New arrivals" (`newest`), 8 services each,
active). Code: `domain/home-section.ts` (the pure rules, `planSection`), `contracts/home-sections.contracts.ts`, `controllers/home-sections.controller.ts`,
`application/home-section-admin.service.ts`, `infra/home-section.repository.ts`; the public read is `application/public-home-sections.service.ts`, served by
`PublicContentController` (`homeSectionList`).

| Route | Permission | What it does |
|---|---|---|
| `GET /admin/home-sections` | `storefront:read` | Every section with its picks (`services`: name, type, group, `onSale`) or pictures; filter `isActive`; default `sort`, then `id`. |
| `POST /admin/home-sections` | `storefront:create` | `{ title, kind, source?, categoryId?, serviceLimit?, serviceIds? }`; active and last; `422` on `title` `too_many` with 12 sections. |
| `PATCH /admin/home-sections/:id` | `storefront:update` | `title`, `source`, `categoryId`, `serviceLimit`, `serviceIds`, `isActive`; at least one key; `kind` is refused. |
| `DELETE /admin/home-sections/:id` | `storefront:update` | `204`; the picks and picture rows go, the stored files stay. |
| `POST /admin/home-sections/order` | `storefront:update` | `{ ids }` = all sections in the wanted order, positions 1..n; `422` on `ids` `stale` otherwise; `{ updated }`. |
| `POST /admin/home-sections/:id/images` | `storefront:update` | Multipart `file`, `title`, optional `linkUrl`; last. `422` on `file`: `wrong_kind` (a `services` section), `too_many` (6 pictures). |
| `PATCH /admin/home-sections/:id/images/:imageId` | `storefront:update` | `title`, `linkUrl` (`null` or empty removes it); at least one key. |
| `DELETE /admin/home-sections/:id/images/:imageId` | `storefront:update` | `204`; the stored file stays. |
| `POST /admin/home-sections/:id/images/order` | `storefront:update` | `{ ids }` = all pictures of the section; `stale` as above; `{ updated }`. |
| `GET /store/v1/home-sections` | public | `{ sections: [{ id, title, kind, source, category, services, images }] }`, active only, in order; query `currency`; `Cache-Control: public, max-age=30`. |

- **Rules** (`planSection`): a section is `services` (source `manual` by default, limit 8, 1 to 24) or `images` (no source, group, limit or picks); the kind never
  changes; `categoryId` goes with the source `category` only (moving away clears it; a deleted group leaves the section with no group and no cards); `serviceIds`
  are allowed only while the source is `manual` (at most 24, no repeats, each an existing service that is not archived); moving away from `manual` keeps the
  picks. At most 12 sections; at most 6 pictures per section. The database repeats the shape of a section in CHECK constraints.
- **The shop's cards** are the cards of `GET /store/v1/services`: an automatic source runs `StorefrontCatalogService.list` with the query the shop would send
  (`featured=true`; `_sort=popular&_order=desc`; `_sort=listedAt&_order=desc`; `categoryId`), `manual` calls `StorefrontCatalogService.cardsOf` (the picks in
  order, only the ones the shop can sell now, the hidden types dropped; decision 088). The retail group, the pricing context (which judges `currency`) and the
  hidden types are read once per request. A `services` section with no card and an `images` section with no picture are left out of the answer.
- **The console's `onSale` mark** comes from the catalog's `StorefrontServices.briefs` (names, types, groups) and `StorefrontQuotes.onSale` (listed, sellable, priced
  for the retail group) with the hidden types applied; one query per kind of data whatever the number of sections.
- **Locks**: create, delete and order take `pg_advisory_xact_lock(hashtextextended('home-sections', 0))`; the order then locks all rows `FOR UPDATE` in id order. A
  picture write locks its section row first; the pictures' order then locks the pictures in id order. So the limits of 12 and 6, "last" and an order hold under
  two requests at once.
- **Picture rule**: the banner picture rule (`PublicImages.store`, `minSide` 400, JPEG, PNG, WebP, at most 2 MiB); stored before the transaction; a removed
  picture or section keeps its file (`unreferenced()` counts `home_section_images`). The upload route is in `MULTIPART_ROUTES`.
- **Audit** (entity `home_section`): `created home section`, `edited home section`, `turned on home section`, `turned off home section`, `deleted home section`,
  `changed the order of`, `added picture to home section`, `edited picture of home section`, `removed picture from home section`, `changed the order of the pictures
  of home section`. A `PATCH` that changes nothing writes no row.
- **A service that goes away**: a deleted service takes its picks with it (the foreign key cascades). A service the catalog archived instead of deleting
  (decision 082: a shop page refers to it) keeps its stored pick, but the console no longer lists it and the shop never shows it; the next save of the picks
  drops the row, and it cannot be picked again. A deleted group leaves the section with `source: 'category'`, `categoryId: null` and no cards in the shop.
- **The three starting sections** are rows inserted by the migration, not code: staff change, switch off or delete them like any other. With no retail group
  every `services` section is left out of the public answer (nothing can be priced) and the `images` sections still show; the currency is judged only when a
  retail group exists.
- **The `category` source** reads the shop list for the group with the sort `group` (decision 090): the services come in the staff's order inside the group,
  as on the services page.
- No cache key, queue, job or outbox event.
- Tests: `test/unit/modules/storefront/domain/home-section.spec.ts` (the rules) and `test/integration/storefront/home-sections.test.ts` (every route, each
  refusal, the limits, concurrent creates, orders and uploads, the audit rows, the permissions and the public read). The file janitor's case for a section
  picture is in `test/integration/platform/upload-janitor.test.ts`.

## Shop settings: Help Center, hidden service types, contact details (decision 088)

Six more flat keys of `settings`, written by `PATCH /admin/storefront/settings` beside the five policies (same permission, one audit row per
changed key, all or nothing): `helpCenter` (boolean, default on), `hiddenServiceTypes` (distinct service types, at least one left on show,
stored in `SERVICE_TYPES` order), `contactTelegram`, `contactFacebook` (`https` links to the known hosts, at most 200 characters),
`contactEmail` (one address) and `contactPhone` (`+` optional, 6 to 20 digits with single spaces or hyphens); texts trimmed, `''` clears.
Checks, stored form and reading back: `domain/policy-rules.ts` (`policyProblem`, `storedSettingValue`, `readSettingValue`, `shopSettingsOf`);
audit labels `STOREFRONT_SETTING_LABELS`.

- **Read side**: `StorefrontShopSettings.read()` (`application/storefront-policies.ts`) from the cached settings snapshot (`SettingsReader`),
  once per request; a damaged row reads as the default, and a list hiding every type hides none.
- **`GET /store/v1/config`** adds `helpCenter`, `serviceTypes` (the types on show) and `contact` (`telegram`, `email`, `phone`, `facebook`,
  `null` when empty).
- **Hidden types** leave every public store read (`domain/hidden-types.ts`: `typesOnShow`, `narrowTypes`): the list's database path narrows
  `SellableFilter.types` in `listFromDatabase`; its engine path and `ResultsService` add `onShow` to `ResultFilters` (a `filter_by` clause no
  facet group drops) and `SearchResolver.resolve` drops a hit of a hidden type; the slug page answers `404`; `categories()` narrows the
  services and drops a category of a hidden type; the suggest filters both services searches (its cached engine part is keyed by the hidden
  types too) and re-checks each service. Nothing hidden: every query is the one of before. The merchant API, orders, checkouts and the
  console are not touched: to stop selling a type to merchants, switch its groups or services off.
- **Help Center off**: `PublicContentService` answers `GET /store/v1/help` with `[]`, the article and its vote with `404`; the staff help
  routes keep working.

## Landing pages, retired (decision 068)

The owner removed the landing pages and the TAC catalogue from the console's Shop content page. A page is now a static page or a blog post and
nothing else: `CONTENT_PAGE_KINDS` is `['static', 'blog']` (`db/schema.ts`), so the contracts, the filters and the examples know only those two, and
creating a page of any other kind is `422` on `kind` (a change never carries a kind). A filter `kind=country` (or `model`, `brand`, `carrier`, `tool`) on the
admin list or on `GET /store/v1/pages` is `422` too, and the slug of an old landing page is `404`. Every read of `infra/content-page.repository.ts` also
keeps to the two kinds (`isKnownKind`), so a landing row left in a database that the migration has not reached yet, or in a backup restored from before
it, is never answered.

Gone with them: `POST /admin/content-pages/generate` (a row of the map, so it stays in the route manifest and is listed in `test/contract/retired.ts`;
no contract, controller method or use case serves it), `domain/page-generator.ts`, `application/page-generator.service.ts`, the carriers read, the
storefront's read of the TAC names (`listTacNames`) and the permission wording "the generator needs `storefront:create`". The audit action
`generated landing pages` stays readable in old audit rows. *Kept:* the table `content_pages` (its column `template_params` is unused), `visits30d` and
`orders30d` on the admin row (still `null`), and the table `tac_catalog` (the risk queue reads it). The migration (0069) deletes the rows of the five landing
kinds and narrows `content_pages_kind_check` to the two kinds; no other table has a foreign key to `content_pages`.

## Feature 29: search

The English storefront search (`search/README.md` has the flow, the fallback and the statistics). Public routes and the console's
index tools (`GET /admin/search/index`, `POST /admin/search/index/rebuild`) share `SearchHttpModule`; the index side (documents, sync, rebuild, terms) is `SearchIndexModule` and
`SearchWorkerModule`. `GET /store/v1/services` keeps its contract; `relevance` is a new sort (the first of the default order, skipped
without `q` and on fallback) and `x-search-engine` / `x-search-truncated` are new response headers. Decision 068 retired the console's
synonym, pin, hidden-term, report and preview tools: the five synonyms of migration 0033 stay in the engine, read only, and the services
schema version 2 links no curation set (the worker's first rebuild after the deploy deletes the old one).

**Ranking values after tuning on the golden set** (`test/integration/storefront/search-golden.test.ts`; all in `search/domain/ranking.ts`): `query_by`
`title,title_words,codes,joins,models,brand,carrier,networks,country_names,category,summary` with weights `10,9,10,8,6,6,5,4,5,4,2`;
`num_typos` `0,2,0,0,0,1,1,1,1,1,1` (nearby `0,2,0,0,0,2,2,2,2,2,2`); `prefix` true except `summary`; `max_candidates` 16;
`drop_tokens_threshold` 0 for the suggest services and the completions, 6 for the nearby search, 1 for the results page;
`typo_tokens_threshold` 6 on the nearby search only; `prioritize_exact_match` true; `sort_by`
`_text_match:desc,_eval(in_stock:true):desc,popularity:desc`. Changed from the plan: `synonym_num_typos` 0 (was 1: with 1 the query
`uk unlock` matched every unlock service through the phrase `sim unlock`), and the completion search takes no typo when the typed text
holds a digit.

## Feature 30: old addresses (English only, decision 039, `docs/briefs/30-english-only.md` section 4.5)

`legacy_slugs` (this module's `additionalTables`; `kind` `service|page|help`, `slug`, `service_id` NULL or a service, cascading) holds
the addresses migration 0035 took from the listings, live pages and published help articles it deleted (for `help` the article id the
address starts with). Nothing writes it afterwards; the demo seed adds `legacy-demo-service` (the service of the seeded listing
`icloud-clean-lost-check`) and `legacy-demo-gone` (no service) for the website's e2e. `GET /store/v1/legacy-slugs/:kind/:slug`
(public, the store's `ip` limiter, no cache header, like `GET /store/v1/pages/:slug`; a strict query: any parameter is 422) answers
`{ path, slug }`: a service whose page answers now (switched on, sellable and priced, `StorefrontQuotes.onSale`) gives
`/services/<slug>`, any other service `/services` with `slug: null`; a page gives `/`, a help article `/help` (only the leading id of
the slug counts). An address that was never retired is 404. The website asks only after its own lookup found nothing.

## Legal documents: the one exception (English only, decision 039, `docs/briefs/30-english-only.md` section 4.4)

A legal document version in another language that a consent record references is the proof of what a person accepted
(`consent_records.legal_document_id`, `ON DELETE RESTRICT`), so migration 0035 retires it (`is_current = false`, the text and the dates
unchanged) instead of deleting it, and migration 0037 keeps `legal_documents.locale` as an archive tag. The rules from then on:

- `legal_documents_locale_check`: a version in force is English (`locale = 'en' OR NOT is_current`); `legal_documents_current_uq` is one
  version in force per type; `legal_documents_version_uq (type, locale, version)` is unchanged, so a retired version and an English one may
  carry the same text (`3.2`).
- `POST /admin/legal-documents` takes no language and writes `en` (the repository sets it); `VERSION_EXISTS` looks at English versions only.
  Publish works on a draft only: a retired version answers `409 NOT_A_DRAFT`. `findCurrent(type)`, `retireCurrent(type)` and the publish
  lock (`pg_advisory_xact_lock` on the type) take no language.
- Staff see a retired version in `GET /admin/legal-documents` (an "earlier" row: not current, `effectiveFrom` set; its read-only `locale` is
  not `en`; `acceptedCount` is its consents) and `GET /admin/legal-documents/:id` (its text). `/store/v1/config`, `/store/v1/pages/<type>`
  and the checkout consents read the version in force, which is English. Evidence packs and the data export print type and version only.

## Feature 31: the automatic publish (`publish/`, decisions 040 and 083, `docs/briefs/31-bulk-publish.md`)

Services go on the shop by themselves (decision 083 removed the staff screens and every route under `/admin/publish-runs`): an automatic
run (`listing_publish_runs` and its rows in `listing_publish_items`) is prepared by a background job and applied by a second job that
publishes one service per transaction. The module is `publish/` (see its `README.md`). A run is made by a Quick add that created active
services (`supplier.quick_add_done`, job `publish_from_quick_add`), by an import that created active services and by a service switched on
(both through the catalog's `ShopHandOver`, which `AutomaticPublish` fills: the run and its `storefront.publish_prepare` event in the writer's
transaction; a service switched on whose listing exists gets its listing switched on instead). Only ready rows are published; every other
row ends `skipped` with its reason, which the catalog's `publishFailure` shows. Decision 085: only the owner's settings and the shop's facts
block a row (no naming hold, a long title is published whole, an empty one falls back to the service's name); its one-time retry
(`publish_holds_retry`, worker only, migration 0079) gives the services the removed holds kept off one more automatic run. Events written: `storefront.publish_prepare`,
`storefront.publish_apply` (ids only), consumed by the `imports` queue (`publish/jobs/publish-outbox-routes.ts`; `docs/queues.md`). A published
service writes what a hand-made listing writes (the listing and its switch, `storefront.listing_changed`, the audit row), in one
transaction; no price.

## Scenarios

None of the 13 map scenarios (`docs/slices/` → `scenarios`) touches this module's tables.

## Permissions

Staff permissions the map requires on this module's admin routes: `legal:*`, `legal:publish`, `settings:storefront`, `storefront:*`, `storefront:publish`.

As built (CRUD rows expand per ALIGNMENT § 4): `storefront:read`, `storefront:create`, `storefront:update`, `storefront:publish`,
`legal:read`, `legal:create`, `legal:publish`. The public routes need none. Keep this list in step with the contracts
(`permission` of each `defineRoute`).

## Events

Outbox events produced (feature 29; payloads are ids only): `storefront.listing_changed { serviceIds }` (`ListingAdminService` create and
update, every service a publish run publishes, and every listing a service switched on puts back on the shop, at most 50 ids an event) and
`search.rebuild_requested { staffId, runId }` (`POST /admin/search/index/rebuild`). Consumed: both, by the worker's
`search-index` and `maintenance` queues (`search/jobs/search-outbox-routes.ts`); catalog's `catalog.services_changed` and
`catalog.category_changed` also reach the `search-index` queue.

## Jobs and schedules

`storefront_popularity` (queue `maintenance`, scheduler `storefront-popularity`, every 30 minutes, `jobs/popularity.ts`): refreshes
`service_listings.sales_30d`. Idempotent, written to `job_runs` (`processed` = rows changed, `result` = `{ services, changed }`).
Documented in `docs/queues.md`.

Search (feature 29, `search/jobs`): on `search-index` `search_sync` (the only writer of documents through the live alias; decision 068
retired `search_settings`); on `maintenance` `search_reconcile` (every `SEARCH_RECONCILE_MINUTES`), `search_rebuild` (03:40 UTC and on demand),
`search_terms_build` (hourly at :20), `search_terms_flush` (every 15 minutes) and `search_terms_purge` (04:10 UTC). All idempotent and
recorded in `job_runs`.

## Cache keys

The catalog routes (`/store/v1/config`, `/store/v1/services`, `/store/v1/services/:slug`, `/store/v1/categories`) read Postgres on every
request (only the browser caches the answers, 30 s): the legal page must always show the version a consent will reference, and the
per-IP limit protects the reads. The shop settings of decision 088 come from the platform's settings snapshot (`gsm:{env}:platform:settings:all`,
60 s, cleared by the settings route after its commit). The search keeps display-only keys, all registered in `docs/cache-keys.md`:
`search-card:{serviceId}`, `suggest:{sha1(p)}` (the hash also covers the hidden service types while some are hidden, decision 088),
`search-facet-labels` (under the `search` version), `search-popular`, the two index locks and the day counters of the statistics. Prices, availability and the searchable rule are never cached. A listing's retail price write moves the
catalog price version after its commit (owner: catalog). A server-side cache with keys per country and currency, deleted
after the commit of listing, price, tax or currency changes, is the next step if the public routes need it.

## Audit resolutions

The pre-Phase-3 audit of the console endpoints (`docs/contract/RESOLUTIONS.md`, machine-readable `docs/contract/resolutions.json`) settled the points below for this module's routes. Where they differ from older text in this README or the endpoint docs, the resolution wins; the endpoint docs, `RULES.md`, `ANSWERS.md` and `MISMATCHES.md` were updated to match.

- `catalog-3` · DELETE /admin/services/:id (an archived or disabled service is never listed or sold)
- `b2c-7` · GET /admin/service-listings, PATCH /admin/service-listings/:id
- `b2c-14` · GET /admin/customers/:id (answers `410` since decision 064; the account detail is `GET /admin/clients/:id`), GET /admin/legal-documents
- `b2c-15` · POST /admin/content-pages/generate (retired by decision 068)
