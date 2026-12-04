# 090: the shop's service list in group order, and a menu of up to 2000 groups

Status: accepted, 2026-12-04 (the owner's order: "on the services page I want all the services shown, grouped: each group's services
together under a header with the group's name, so the page is in order"). Builds on decisions 063 (the stored order of services),
078 (the stored order of groups), 083 and 088 (what the shop lists).

## Context
A group is a `service_categories` row. The console's Product / Services page calls it a group, and staff drag the groups, and the services
inside a group, into the order they want. The shop's services page will read `GET /store/v1/services` page by page in that order and
draw a header whenever the group changes. The route could not sort by group: its sorts were `featured`, `sort` (the listing's own
position), `title`, `popular`, `listedAt`, `price` and `relevance`, none of which knows a group. The menu route,
`GET /store/v1/categories`, already lists the groups in staff order but stopped at 500, and the owner's catalog has 444 groups and grows.

## Decision: the sort `group`
`GET /store/v1/services?_sort=group` (with `_order=asc` or `desc`) orders the services by:
1. the position of the group: `service_categories.sort`, then `service_categories.id`. This is the order `GET /store/v1/categories` lists the
   groups in; both read one definition, `CATEGORY_ORDER` in `catalog/infra/storefront-services.repository.ts`;
2. the staff's order inside the group: `services.sort`, then `services.name`. This is the order the console's Product / Services table
   shows (`GET /admin/services` with `_sort=sort`: group position, then `sort`, then name, decision 063);
3. the service id.

`desc` reverses the whole sequence (the last group first and, inside a group, the last service first). The order is total because the id
ends it, so a sort key named after `group` only breaks ties that cannot happen: it is accepted and has no effect. A key named before it
still counts (`_sort=featured,group` puts the featured services first and each run in group order).

The default sort does not change, and a request that does not name `group` runs exactly the queries it ran before (the listing query only
joins when the sort names `group`).

## Where the two halves live
The module boundary decides it. The group order is the catalog's: `service_categories` and `services.sort` belong to the catalog module.
The listing queries are the storefront's and read only `service_listings`. So:
- **The catalog orders the ids.** `StorefrontServices.inGroupOrder(db, ids)` (repository function `findServiceIdsInGroupOrder`) takes the
  sellable, priced ids of the request and returns the ones that exist in group order. It is the one place that knows the order, and
  Postgres orders the names, so the shop and the console never disagree on accents or case.
- **The listing query positions its rows.** With `group` in the sort, `pageListings` and `allListings` join
  `unnest($ids::bigint[]) with ordinality` and order by the ordinality, which is the place of the row's `service_id` in that list.

Why a join and not `array_position($ids, service_id)`: the join is hashed, so Postgres reads the (at most 10 000) ids once and looks each
listing up. `array_position` walks the array for every row, about 50 million comparisons for 10 000 rows on every page, and a subquery
per row would do the same. The list is bound as ONE array parameter (`bigintArray` in `src/infra/db/list-sql.ts`: a Postgres array literal
cast to `bigint[]`), never one placeholder per id, so no statement limit applies to it. Every row the filters keep has its id in the list
(the list is the sellable ids), so the inner join drops no row and `x-total-count`, which is a count over `service_listings` alone, stays
exact.

## The three paths of `StorefrontCatalogService.list`
- **The plain SQL page** (`pageListings`): the ids are put in group order, the page query joins and orders by the place, the filters and
  the paging are the ones of before.
- **The priced path** (`allListings`, used with `minPrice`, `maxPrice` or a `price` sort): the rows are read in group order before the
  price filter and the page is cut after it. `applyPriceSort` treats a `group` key as one nothing ties on (its value is the service id), so
  `_sort=group,price` stays in group order and `_sort=price,group` sorts by price with equal prices in group order (a `price` named before
  `group` wins, as it does over any key after it).
- **The text search.** When the database answers (the engine is off, down or not ready) `group` orders the matches like any other sort.
  When the search engine answers, the engine's order is the request's meaning only for `relevance`, and the index holds no group order: a
  document has the category's id and name, never its position (decision 078), nor the service's position inside its group (the document's
  `sort` is the listing's own). The other explicit sorts are executed by the engine except `price`, which is applied in code over the best 1000
  matches. `group` follows `price`: the request is a read of the best 1000 matches (`x-search-truncated: true` when more matched), and
  `applyGroupSort` puts them in group order in code, over the same capped set, with the places the catalog gives (`inGroupOrder` over the
  resolved hits). Rows that tie on the keys before `group` are re-ordered; the keys after it have no effect. `x-total-count` is the number of
  matches read, as for a price sort. The route description says so.

## The menu holds up to 2000 groups
`MAX_CATEGORIES` of `GET /store/v1/categories` goes from 500 to 2000 and the route's description says 2000. The route still reads the ids
the list reads (at most 10 000 sellable services), so a category count still equals the list total filtered by it.

## Consequences
- The `sorts` of `GET /store/v1/services` gain `group` (last); `ListingSort` and `ListSortField` gain it. No new route, table, column,
  index, migration, queue, job, cache key, event or permission. The routes' generated documents (route manifest and slices, contract
  documents, OpenAPI) are rebuilt by the lead after the merge.
- The catalog's public service gains one read (`inGroupOrder`); `bigintArray` joins the database helpers.
- A request with `_sort=group` costs one more query (the ids put in order) and a join with a hash of the ids; the cap of 10 000 ids
  bounds both. Nothing is cached.
- The search results route (`GET /store/v1/search`) keeps its own sorts (`relevance`, `popular`, `title`, `listedAt`, `price`); it does
  not take `group`.

## Tests
`test/unit/infra/db/list-sql.spec.ts` (`bigintArray` binds one parameter), `test/unit/modules/storefront/domain/price-sort.spec.ts`
(`applyGroupSort`, and `group` beside `price`), `test/integration/catalog/storefront-group-order.test.ts` (the order, with ids that do
not follow it, 70 000 ids in one statement, the link to the menu's order), and in
`test/integration/storefront/storefront-catalog.test.ts` the route: the exact sequence of both directions, with a `categoryId` filter,
a `type` filter, `minPrice` (the priced path), a price sort before and after it, across two pages with the exact `x-total-count`, the
default order unchanged, the database search, the first appearance of each group equal to the menu route's order, and a menu of 501 groups.
`test/integration/storefront/search-api.test.ts` covers the engine path.
