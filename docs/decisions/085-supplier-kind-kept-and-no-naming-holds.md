# 085: services keep their supplier's kind; the shop publishes without the naming holds

Status: accepted, 2026-12-02 (the owner's order: "cancel this rule and move the same type from the supplier; remove the rule 'It was not put on
the shop because the title is over 100 characters' and any rule that blocks services"). Supersedes decision 042's "our imei type keeps its
meaning" (decision 073 already made the imei type force nothing) and the naming holds of decision 083's automatic publish.

## 1. The supplier's kind is kept
- The import (`importShape`: the preview, the import, the Quick add) gives a supplier service the catalog type of the supplier's own type. An IMEI
  supplier service whose main box asks for something else (`CUSTOM`: a serial number, an ECID) stays an `imei` service: its first field is
  that box (the main input, supplier key `IMEI`, judged by its own field type, never as a 15-digit IMEI), then the fields of `Requires.Custom`.
- The supplier sync's adoption of a main box (`ServiceImporter.adoptMainInput`, decision 071) no longer changes a service's type or category: it
  only makes the box the service's first, main-input field as before.
- Existing services: a one-time job (migration 0079 writes an outbox event that only the worker routes, like 0046) moves every live `server`
  service that decision 042's rule converted back to `imei`, into the `imei` group of the same name; each moved service writes its search
  event and an audit row (`moved back to its supplier's kind`, by the system). Idempotent: a second run finds nothing. The details below
  (review of 2026-12-02) keep what merchants see and pay as it was.
- Only what the rule converted: every supplier link of the service points at a supplier service of type IMEI, at least one of them
  describes a main box that is not an IMEI (`CUSTOM`: allowed, named, not named only IMEI; the suppliers module's `supplierMainInput(raw)`
  is not `null`), and the service has a main-input field. The catalog cannot import the suppliers module (it imports the catalog), so the
  catalog's foreign reads hold a copy of that check (`hasSupplierMainBox`), and a unit test holds the two together.
- Who sees a moved service: a new `imei` group copies the old group's switch and allowed ranks. An existing `imei` group that holds no live
  service (decision 042 may have emptied it, so its switch or ranks may be stale) takes the old group's (an `edited category` audit row by the
  system). One that holds live services keeps its own, and each moved service's audit row records both groups' switch and ranks
  (`categoryVisibility`: `made`, `same`, `copied` or `kept`).
- What a moved service costs merchants: nothing changes, or nothing moves (second review of 2026-12-03). The price resolver takes the first
  matching category rule across every kind (priority, then one rank before every rank, then id), so the rules of two groups cannot be
  merged on one group without changing a price; the first fix round's merge by rank and kind did that and is gone. The move weighs the
  two groups' category rules before it moves anything (`categoryRuleMove`; a rule "can apply" when it is switched on and has not ended):
  - the `imei` group has a rule that can apply: the `server` group and its services are left as they are;
  - else the `imei` group holds no live service: every rule of the `server` group goes along. A `server` group the move leaves with no
    service row at all is deleted and its rules are moved onto the `imei` group (`movedPricingRuleIds` in the `deleted category` audit
    row); one that keeps a service keeps its rules, and the `imei` group gets copies in the same order (`copiedPricingRuleIds` in an
    `edited category` audit row). This closes the first round's open point;
  - else (the `imei` group holds live services and no rule that can apply): the services move when no rule of the `server` group can
    apply either (switched-off or ended rules of an emptied group go with it, `droppedPricingRuleIds`); otherwise the group is left.
  A group that is left writes one audit row (`left as a server group (pricing rules differ)`, with the service ids, the `imei` group
  and the rule ids), a warning in the log and `groupsHeld` in the job's result; staff move those services by hand, where they see the
  prices. Production on 2026-12-03 (read only): 8 services in 3 `server` groups, each group holding only those services, no `imei`
  group of the same name and no pricing rule at all, so 3 groups are made, 3 deleted and none is left. The retail price rules are not
  carried: nothing reads `retail_price_rules` since decision 083 (a retired row goes by the cascade).
- The catalog price version moves after the commit of every group that moved a service, so a run that fails at a later group (a deadlock
  with a staff edit) or stops has already moved it for what it committed; the retry moves it again for what it moves.
- Our Dhru server's `imeiservicelist` describes an `imei` service whose main-input field is not of type `imei` or `imei_bulk` (and not labelled only IMEI)
  with Dhru Fusion's `CUSTOM` block, as the suppliers module reads it: `{ allow: '1', bulk: '0', customname: <label>, custominfo: '',
  customlen, maxlength, isalpha: '0', regex: '' }`, the lengths read back from the pattern the import builds (`^.{min,max}$`), else `''`;
  our own pattern is never sent. `Requires.Custom` still leaves the main-input field out: it travels as `IMEI`. An incoming
  `placeimeiorder` takes its `IMEI` as that field's value (judged by the field, never as a 15-digit IMEI), stores it as the order's main
  input (`orders.imei`; the stored inputs keep what the request sent, decision 073) and the dispatch sends it as `IMEI`.

## 2. The shop publish keeps only the blocks that follow the owner's settings
- Removed holds (a row with them is `ready` and published; the flags stay as information): `title_long` (over 100 characters),
  `duplicate_name`, `title_taken`, `quantity_text`, `multi_country`. Removed blocks: `title_too_long` (over 200: the whole title is
  published) and `title_missing` (the title falls back to the service's name, then the supplier service's name).
- Kept blocks: `already_listed`, `service_disabled`, `category_inactive`, `b2b_only`, `not_orderable` (file services), `supplier_unavailable`,
  `out_of_stock`, `price_missing` (no typed price and a cost of 0), `slug_taken` (only an address staff typed).
- One-time retry: the same migration (or a second event) makes one automatic run of every live, active service without a listing whose
  latest automatic attempt ended with one of the removed reasons. Nothing else is retried (`left_out` rows of old staff runs stay as they are).
- No service is put in two live runs (review of 2026-12-02): the retry leaves out a service that a live automatic run holds. A `preparing` run
  is prepared by the new code. A `queued` or `running` run the old code prepared would have ended its held rows with a removed reason after
  the retry had run, and nothing would try them again; so the new apply first ticks the rows of an automatic run that only a removed reason
  holds (`tickRowsHeldByRemovedReasons`), and the publisher judges them like any row: they are published (or end with a reason that stays).
  The retry therefore skips those services instead of excluding only `preparing` runs. For such an old row with an empty title the
  publisher falls back to the service's name, and its address to `service-<id>` when neither the title nor the row gives one (the last
  fallback of the new preparation), so no row ends `title_missing` for want of an address.
- Staff can save a published long title: the listing routes take a `publicTitle` of up to 500 characters (`LISTING_TITLE_MAX`; other
  titles keep 200). 500 is far over the titles the naming makes (a service name staff type has at most 120 characters; the naming adds
  device and carrier words) and still a sane bound for a heading; a longer published title would have to be shortened before a save.

## Release
Backend only (the console keeps working; its words for the old reasons stay for old rows). The jobs run in the worker after the deploy.
