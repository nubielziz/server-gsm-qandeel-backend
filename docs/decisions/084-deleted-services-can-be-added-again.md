# 084: a deleted service no longer counts as added from its supplier

Status: accepted, 2026-12-02 (the owner's report from the live console: after deleting a group, the Suppliers page's +Add Group shows
nothing to add for it, e.g. amrr-unlocker's "Check iFreeiCloud All in One": 64 services, all archived). Changes feature 26's rule "an
archived service counts as imported" and the import's "an archived service counts as unchanged". Decisions 082 and 083 stand.

**Context.** Deleting a group (decision 082) or a service archives every service a supplier link refers to, so the link stays for the
history of its orders. The supplier add forms counted any link as "in the console", so the deleted services could never be added again.

## The rule

1. A supplier service counts as **imported** (in the console) only when a **live** service is linked to it. An archived service (deleted
   alone, or with its group) does not count: in `GET /admin/suppliers/:id/service-groups` it is `addable` again, a Quick add takes it,
   `GET /admin/suppliers/:id/services` says `imported: false` (and `linkedServiceId` names live services only), and the import's preview
   and import treat it as `new`.
2. Adding it again creates a **new** service with a link of its own (the link key is `(service_id, supplier_service_id)`, so both links can
   exist). The archived service is not brought back and keeps its link and its orders; once the new service is live, the supplier service is
   imported again and nothing more is created.
3. Applies to every archived service, not only the ones of a deleted group: deleting a service now always frees it to be added again.

No migration; no route or wire shape changes (the counts change). The console shows the server's counts as before.
