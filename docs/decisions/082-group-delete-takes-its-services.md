# 082: deleting a group deletes the services in it

Status: accepted, 2026-12-02 (the owner's order, from the console's Product / Services page: "when delete group it will delete all services
assigned to it"). Supersedes RESOLUTIONS catalog-6 (a group with any service row, live or archived, could not be deleted: `409
CATEGORY_IN_USE`). RESOLUTIONS catalog-3 (archive or delete one service) stands and is now the rule for every service of the group.

**Context.** A group of 40 imported services could only be deleted after 40 single deletes, and a group whose services had orders could never
be deleted at all ("turn it off instead"), because the archived services kept for order history held the group by a restrict key.

## The rule

1. **`DELETE /admin/service-categories/:id` takes its services**, in one transaction. Each live service of the group follows the service
   delete (`ServiceRemoval`, shared with `DELETE /admin/services/:id`): deleted with its pricing rules when nothing refers to it, else
   archived (disabled, hidden from every list and reader, its service pricing rules off) because orders, supplier links, a shop page,
   codes, checkout sessions or help articles use it. One audit entry per service (`deleted service` or `archived service`, naming the group
   as `deletedWithGroup`) and one for the group (`deleted category`, with `deletedServiceIds`, `archivedServiceIds` and
   `detachedArchivedServiceIds`).
2. **An archived service loses its group** when the group is deleted: `services.category_id` may be null, only on an archived row
   (`services_category_check`, migration `0076_services_category_optional`). Its orders keep the service and show no group name (the order
   read already left-joins the group). A live service always has a group; code that reads live services takes it through `liveCategoryId`,
   which fails loudly on a null.
3. **Lock order:** the group row `FOR UPDATE`, then its live services `FOR UPDATE` in id order: the order of every path that writes into
   a group (a service create, a supplier import, a retail or pricing rule of the group take the group first), so they wait for each
   other, and a create or move into the group after the delete finds it gone. A staff edit that sends the group or the type locks its
   service first and the group after; when it meets the delete, Postgres aborts one of the two (a deadlock, which rolls everything back).
   An aborted delete runs again, up to three tries in all (`isRetryableClash`); an aborted edit answers `409` "try again", as every
   deadlock does. `409 CATEGORY_IN_USE` "A service was added to <name> while it was being deleted. Try again." stays as a guard for a writer
   that skips the group lock.
5. **Readers of archived services:** the order read and the publish run's rows (`GET /admin/publish-runs/:id/items`) left-join the group; a
   row without one shows an empty group name and keeps its place in the page and the count.
4. **Unchanged:** the answer is `204`, the permission `catalog:delete`, the group's pricing rules and retail price rule go with it, the
   catalog price version moves after the commit, and the shop's search drops the services (`catalog.services_changed`).

## Release

The migration only drops a NOT NULL and adds a check every stored row meets, so it runs before the new API starts; the API of the release
before never writes a null. The console's delete question names the services that go with the group (console decision 045); either can be
released first (an old console only words the question as before; the server now deletes instead of refusing).
