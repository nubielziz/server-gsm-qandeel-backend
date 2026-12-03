# 088: shop settings: the Help Center switch, hidden service types, contact details

Status: accepted, 2026-12-03 (the owner's three requests: "Help center: add a setting to switch it off or on in the admin settings";
"the ability to hide chosen service types from the system and remove them from the navbar"; "add contact details at the bottom of the
site: Telegram, email, phone number, Facebook page". The owner has not sent the details, so staff type them in the console).

## Context
The shop had no way to switch the Help Center off, to show only some service types, or to show contact details. The storefront policies
(feature 16) are already flat keys of the `settings` table written by `PATCH /admin/storefront/settings`; the three requests are more of
the same kind, so they go the same way: no table, no migration, no new route.

## The six keys
Written by `PATCH /admin/storefront/settings` (permission `settings:storefront`, one audit row per changed key, all or nothing; the answer
holds every key that has a value, the five policies included). `GET /admin/settings` shows them like every other key.

| key | value | default (row missing or damaged) | check | audit label |
|---|---|---|---|---|
| `helpCenter` | boolean | `true` | JSON boolean | Help Center |
| `hiddenServiceTypes` | list of service types | `[]` | a list; every item a service type; no repeats; at least one type stays on show ("Keep at least one service type on show."); stored in the order of the type list | Hidden service types |
| `contactTelegram` | text | `''` | `''` clears; else an `https` link to `t.me` or `telegram.me`, at most 200 characters | Contact: Telegram |
| `contactFacebook` | text | `''` | `''` clears; else an `https` link to `facebook.com`, `www.facebook.com`, `m.facebook.com`, `fb.com`, `www.fb.com` or `fb.me`, at most 200 characters | Contact: Facebook |
| `contactEmail` | text | `''` | `''` clears; else one email address (the repo's email check), at most 254 characters | Contact: email |
| `contactPhone` | text | `''` | `''` clears; else an optional `+`, then digits with single spaces or hyphens between them, 6 to 20 digits, at most 30 characters | Contact: phone |

Texts are trimmed before the check and stored trimmed. A link is parsed with `new URL` (never matched by a pattern over user text); a link
with a user name, a password or a port is refused too. The audit words are `turned on setting` / `turned off setting` for `helpCenter` and
`changed setting` for the other five (the five policies keep their `policy` words). The list of types is always `SERVICE_TYPES` of the
catalog, never written by hand, so a new type needs no change here.

Reading back (`shopSettingsOf`): a missing or damaged row reads as the default, so the shop keeps working: `helpCenter` that is not a
boolean is on; `hiddenServiceTypes` that is not a list hides nothing, unknown items are dropped, and a list that would hide every type
hides none (the route never stores one); a contact detail that is not a text, or is empty, is `null`.

## What the shop sees
`GET /store/v1/config` gains `helpCenter`, `serviceTypes` (the types on show, in the order of the type list: all of them when nothing is
hidden; the shop's menu draws from it) and `contact` (`telegram`, `email`, `phone`, `facebook`, each `null` when empty). `policies` stays
`{ guestCheckout, withdrawalWaiver }`.

The public reads take the settings from the settings snapshot `SettingsReader` caches (`StorefrontShopSettings`, one cache read for all
keys, read once per request). The route clears the snapshot after its commit, so a change shows at once in the API and never later than
the snapshot's 60 seconds; the shop's own short caches (30 seconds of `Cache-Control`, its server cache) come on top: about a minute in
all. No new cache key.

## What "hidden" means
A hidden type is not on show to shop visitors. Every public store read leaves its services out:
- `GET /store/v1/services` (with and without `q`, both engines) and its total: the database path narrows the catalog's type filter
  (`narrowTypes`: the requested types minus the hidden ones; when none were requested and some are hidden, the types on show); the search
  engine path adds the types on show to the `filter_by` and re-checks each hit's type in Postgres (`SearchResolver.resolve`);
- `GET /store/v1/services/:slug`: `404` for a service of a hidden type;
- `GET /store/v1/categories`: the services are narrowed the same way, so a category's count still equals the list total filtered by it,
  and a category of a hidden type is left out;
- `GET /store/v1/search`: the types on show bound every engine search, the facet counts of every group included (the bound is not a
  selection, so the `type` facet counts only types on show); hits are re-checked; the fallback gets the same hidden types;
- `GET /store/v1/search/suggest`: both services searches keep to the types on show, so no service and no filter chip comes from a hidden
  type; each service is re-checked; the cached engine part is keyed by the typed text and, while types are hidden, by them too.
- A `type` filter that names a hidden type finds nothing (never an error).

When nothing is hidden every query is exactly the one of before (no extra predicate, no extra parameter, the same cache key).

What it does not touch: the search index (documents stay; the filter is at query time), the phrase completions of the suggest (the
terms collection has no type; a completion of a hidden service leads to a search that shows nothing of it), the merchant API and portal
(`/client/*`, REST v1, Dhru), order placement, checkout sessions already open, the supplier import, and the console's own reads. **To stop
selling a type to merchants, switch its groups or services off.**

## Help Center off
While `helpCenter` is `false`, `GET /store/v1/help` answers `200 []` (`x-total-count: 0`), `GET /store/v1/help/:slug` and
`POST /store/v1/help/:slug/vote` answer `404 NOT_FOUND` (the vote before spending a limiter point). The staff help routes
(`/admin/help-articles*`) keep working, so articles can be prepared while the Help Center is off.

## Release
Backend first (the new config fields are additions; the shop and the console read them in their own releases). No migration.

## Limits found in review

- A checkout session can still be opened for a service of a hidden type by a caller who sends its id directly: the checkout is out of
  scope here (hiding is about what the shop shows). Switch the service or its group off to stop selling it.
- A contact link is stored as typed, so a link with white space, a quote, a backslash or an angle bracket is refused.

