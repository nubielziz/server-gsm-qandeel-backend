// Route contracts of the services (map domain B, routes /admin/services, stage 4): list, show, create, change, delete and
// the replace-all custom fields. Shapes match the console's Service and ServiceDetail
// (docs/contract/endpoints/catalog.md, RESOLUTIONS catalog-1, -2, -3, -9, -11, -13 and -14). Decision 060 adds the Catalog page's
// facts of a row (attention reasons, shop price, shop page), its filters and the shop price sort: `attention`, `retailPrice` and
// `retailPriceSource` reach every reader and are required; the keys that depend on a permission stay optional for good. The merchant
// switches of feature 7a (`allowCancel`, `allowVerify`, `verifyWindowH`) are required since the console reads them (decision 063).
// Decision 069 adds `stockDelivery`, `stockAvailable` and `ownCost` to the row (required: the console carries them), `stockDelivery` and
// `ownCost` (0 to 1,000,000,000) to the create and change bodies, and the list filter `stockDelivery`. Decision 072 retires
// `PUT /admin/services/:id/options`: the option lists of a service are read only (`options` of the detail row). Decision 083: no shop
// price rules (`retailPriceSource` is `manual` or `null`; `retailPriceRule`, `retailPriceWaiting` and the reason `price_proposal` are
// gone) and the clearance switch `allowBelowCost` (required on the row, accepted by the change).
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { defineRoute, listQuery, zDecimal, zId, zIdParam, zIsoDateTime, zMoney } from '../../../common/contract';
import { MAX_OWN_COST } from '../domain/code-stock';
import { MAX_QTY_OPTIONS, MAX_QUANTITY } from '../domain/quantity-rule';
import { ATTENTION_REASONS, SHOP_BLOCKS } from '../domain/service-attention';
import { SERVICE_FIELD_TYPES, SERVICE_OPTION_LISTS, SERVICE_TYPES } from '../db/schema';
import { FIELD_TYPE_DESCRIPTION, NamedRef, NonNegativeMoney, PositiveMoney } from './shared';

/** The largest position a service may be given (the CHECK `services_sort_check`): the same bound as a shop page's. */
export const MAX_SERVICE_SORT = 1_000_000;

/** The longest verification window a service may offer: 30 days. */
const MAX_VERIFY_WINDOW_H = 720;

const ServiceTypeField = z.enum(SERVICE_TYPES);
const StatusField = z.enum(['active', 'disabled']);
const ExecutionModeField = z.enum(['auto', 'manual']);

/** A service as the console reads it, with the figures worked out in SQL (catalog-1). */
const ServiceRow = z.object({
  id: zId,
  name: z.string(),
  code: z.string(),
  type: ServiceTypeField,
  status: StatusField,
  executionMode: ExecutionModeField.describe(
    '`auto` goes through a supplier, `manual` to staff (`services.fulfillment`).',
  ),
  categoryId: zId,
  category: NamedRef.nullable(),
  basePrice: zMoney,
  cost: zMoney.describe(
    'The effective cost (B117): the larger of `ownCost` and the cost of the first supplier link an order can use.',
  ),
  ownCost: zMoney.describe(
    "The service's own cost that staff set (decision 069; a supplier import writes the supplier's cost here). `cost` never falls " +
      'under it.',
  ),
  costChangedFrom: zMoney
    .nullable()
    .describe('The previous effective cost when it rose since the price was set; else null.'),
  minProfit: zMoney.describe('Always `0.0000`: no minimum profit counts any more (decision 081).'),
  floorPrice: zMoney.describe(
    'The lowest price accepted: the effective cost (decision 081); `0.0001` while `allowBelowCost` is on (decision 083).',
  ),
  marginPct: zDecimal.describe('(basePrice - cost) / basePrice x 100, four decimals (negative under the cost).'),
  belowFloor: z.boolean().describe('`basePrice` is under `floorPrice`; never while `allowBelowCost` is on.'),
  allowBelowCost: z
    .boolean()
    .describe(
      'Clearance (decision 083): while on, the floor of every price of the service (base, group, client, shop) is `0.0001` instead ' +
        'of the cost, so a price under the cost is saved, never lifted to the cost, and charged as it is. Only an Owner changes it.',
    ),
  stockDelivery: z
    .boolean()
    .describe(
      'Delivered from code stock (decision 069): only such a service holds inventory codes, and only its orders take codes from the ' +
        'stock at placement.',
    ),
  stockAvailable: z
    .number()
    .int()
    .min(0)
    .describe("How many of the service's codes are `available` now; `0` for a service without codes (decision 069)."),
  slaMinutes: z.number().int().min(1),
  supplier: NamedRef.nullable().describe('The first active supplier link by priority.'),
  fallbackSupplier: NamedRef.nullable().describe('The second active supplier link by priority.'),
  allowCancel: z
    .boolean()
    .describe(
      'Whether a merchant may cancel an order of this service that was never sent. While it is on, an order placed on the website waits 2 minutes before it is sent to its supplier (decision 075). Sent to every reader.',
    ),
  allowVerify: z
    .boolean()
    .describe('Whether a merchant may ask for the verification of a completed order. Sent to every reader.'),
  verifyWindowH: z
    .number()
    .int()
    .min(0)
    .max(MAX_VERIFY_WINDOW_H)
    .describe(
      'How many hours after completion the merchant may ask for verification; `0` means no window. Sent to every reader.',
    ),
  sort: z
    .number()
    .int()
    .min(0)
    .max(MAX_SERVICE_SORT)
    .optional()
    .describe(
      'The position staff gave the service among the services of its category (decision 063); `0` when never set. Merchants and ' +
        'API clients read services by category position, then this, then the name. Always sent; optional in the schema only because ' +
        "the console's `Service` type and its mock rows do not carry it yet (a required key would fail the harvested fixtures). Set " +
        'with `POST /admin/services/order`.',
    ),
  minQty: z
    .number()
    .int()
    .min(1)
    .max(MAX_QUANTITY)
    .describe('The smallest quantity of one order; with `qtyOptions` the smallest pack.'),
  maxQty: z
    .number()
    .int()
    .min(1)
    .max(MAX_QUANTITY)
    .describe('The largest quantity of one order; with `qtyOptions` the largest pack.'),
  qtyOptions: z
    .array(z.number().int().min(1).max(MAX_QUANTITY))
    .max(MAX_QTY_OPTIONS)
    .describe('Fixed pack sizes, ascending; empty means any whole quantity from `minQty` to `maxQty`.'),
  attention: z
    .array(z.enum(ATTENTION_REASONS))
    .describe(
      'Why the service needs staff attention (decision 060), in this order: `no_supplier` (an automatic service with no active ' +
        'supplier link and, when it is delivered from code stock, no available code: decision 069), `below_floor` (the price is under the floor), ' +
        '`publish_failed` (the latest automatic publish attempt did not publish it, refused or skipped, the service has no shop page ' +
        'and `shopBlocked` is `null`: decision 083). Only enabled services have ' +
        'reasons; `[]` when none holds. `publish_failed` is left out without `storefront:read`. Sent to every reader.',
    ),
  retailPrice: zMoney
    .nullable()
    .describe(
      'The shop price staff typed (the retail group price, net USD before VAT); `null` when nothing is typed: the shop then ' +
        'sells at `cost` (decision 083). Sent to every reader.',
    ),
  retailPriceSource: z
    .enum(['manual'])
    .nullable()
    .describe(
      '`manual` when a person typed the shop price, `null` when nothing is typed (decision 083). Sent to every reader.',
    ),
  listingId: zId
    .nullable()
    .optional()
    .describe(
      'The shop page (listing) of the service, the id the listing routes take; `null` when it has none. Left out without ' +
        '`storefront:read`.',
    ),
  isListed: z
    .boolean()
    .optional()
    .describe(
      'The service has a shop page that is switched on (false with none, or one switched off). Left out without ' +
        '`storefront:read`.',
    ),
  shopBlocked: z
    .enum(SHOP_BLOCKS)
    .nullable()
    .optional()
    .describe(
      'Why the service cannot go on the shop, in the order the publish rule judges it: `service_disabled`, ' +
        '`category_inactive`, `b2b_only` (the category is not offered to the retail group), `not_orderable` (a file ' +
        'service); `null` when nothing blocks it. Left out without `storefront:read`.',
    ),
});

/** One custom field of a service (Dhru `Requires.Custom`). */
const FieldRow = z.object({
  key: z
    .string()
    .describe(
      'The hidden identifier the server made from the name when the field was created. It never changes; the order forms send ' +
        'their answers under it.',
    ),
  name: z
    .string()
    .describe(
      'The field name: never empty, unique in the service ignoring letter case, and exactly what a supplier receives in ' +
        '`CUSTOMFIELD`.',
    ),
  label: z.string().describe('The text buyers read.'),
  fieldType: z.enum(SERVICE_FIELD_TYPES).describe(FIELD_TYPE_DESCRIPTION),
  required: z.boolean(),
  options: z.array(z.string()).describe('The choices of a `select` field.'),
  regex: z.string().describe('`""` when there is no pattern. A pattern is in the supported form of decision 051.'),
  isMainInput: z
    .boolean()
    .describe(
      "The field is the service's main input: its value travels as the IMEI parameter, never inside `CUSTOMFIELD`. At most one " +
        'field of a service.',
    ),
});

/** One entry of a model, network or MEP list. */
const OptionRow = z.object({
  list: z.enum(SERVICE_OPTION_LISTS),
  value: z.string(),
  label: z.string(),
  supplierValue: z.string(),
});

const ServiceDetailRow = ServiceRow.extend({
  fields: z.array(FieldRow),
  options: z.array(OptionRow),
  groupPrices: z.array(z.object({ groupId: zId, price: zMoney })),
  publishFailure: z
    .object({
      runId: zId.describe(
        'The automatic publish run of the attempt (an internal record since decision 083: no route reads it).',
      ),
      reason: z
        .string()
        .describe(
          'Why the attempt did not publish the service (decision 083): a blocking reason such as `supplier_unavailable`, ' +
            '`b2b_only` or `price_missing`, or `service_gone` or `failed`. An attempt before decision 085 may also name a ' +
            'naming hold that decision removed (`title_long`, `duplicate_name`, `title_taken`, `quantity_text`, `multi_country`, ' +
            '`title_missing`, `title_too_long`); the one-time retry of decision 085 tried those services again.',
        ),
      detail: z.string().nullable().describe('The words staff read about it; `null` when none.'),
      at: zIsoDateTime.describe('When the attempt finished.'),
    })
    .nullable()
    .optional()
    .describe(
      'Why the latest automatic publish attempt did not put the service on the shop, refused or skipped, while `attention` holds ' +
        '`publish_failed` (decisions 060 and 083); `null` otherwise. Staff fix the service and make its shop page by hand ' +
        '(`POST /admin/service-listings`). Left out without `storefront:read`.',
    ),
});

const SERVICE_EXAMPLE = {
  id: 5,
  name: 'AT&T USA Unlock',
  code: 'IMEI-ATT-USA',
  type: 'imei',
  status: 'active',
  executionMode: 'auto',
  categoryId: 4,
  category: { id: 4, name: 'Carrier unlock' },
  basePrice: '17.2800',
  cost: '13.5000',
  ownCost: '0.0000',
  costChangedFrom: null,
  minProfit: '0.0000',
  floorPrice: '13.5000',
  marginPct: '21.8750',
  belowFloor: false,
  allowBelowCost: false,
  stockDelivery: false,
  stockAvailable: 0,
  slaMinutes: 1440,
  supplier: { id: 3, name: 'DHRU Pro' },
  fallbackSupplier: null,
  allowCancel: false,
  allowVerify: false,
  verifyWindowH: 0,
  sort: 0,
  minQty: 1,
  maxQty: 1,
  qtyOptions: [],
  attention: [],
  retailPrice: '25.9900',
  retailPriceSource: 'manual',
  listingId: 5,
  isListed: true,
  shopBlocked: null,
} as const;
const FIELD_EXAMPLE = {
  key: 'imei',
  name: 'IMEI',
  label: 'IMEI',
  fieldType: 'imei',
  required: true,
  options: [],
  regex: '',
  isMainInput: true,
} as const;
const OPTION_EXAMPLE = { list: 'model', value: 'iphone15', label: 'iPhone 15', supplierValue: '' } as const;

const ServiceName = z.string().trim().min(1, 'Enter a name.').max(120, 'Use at most 120 characters.');
const ServiceCode = z.string().trim().min(1, 'Enter a code.').max(40, 'Use at most 40 characters.');
const SlaMinutes = z.number().int('Enter whole minutes.').min(1, 'Enter minutes, 1 or more.').max(2_147_483_647);
const AllowCancel = z
  .boolean()
  .describe('Lets a merchant cancel an order of this service that was never sent (default `false`).');
const AllowVerify = z
  .boolean()
  .describe('Lets a merchant ask for the verification of a completed order (default `false`).');
const VerifyWindowH = z
  .number()
  .int('Enter whole hours.')
  .min(0, 'Enter 0 or more hours.')
  .max(MAX_VERIFY_WINDOW_H, `Use at most ${MAX_VERIFY_WINDOW_H} hours.`)
  .describe('Hours after completion in which a merchant may ask for verification; `0` means no window (default `0`).');
const QuantityBound = z
  .number()
  .int('Enter a whole number.')
  .min(1, 'Enter 1 or more.')
  .max(MAX_QUANTITY, `Use at most ${MAX_QUANTITY}.`);
const StockDelivery = z
  .boolean()
  .describe(
    'Delivered from code stock (decision 069): only such a service takes inventory codes and only its orders take codes from the ' +
      'stock (default `false`).',
  );
const OwnCost = NonNegativeMoney.refine(
  (value) => new Decimal(value).lte(MAX_OWN_COST),
  `Use at most ${MAX_OWN_COST}.0000.`,
).describe(
  "The service's own cost, from 0 to 1000000000 like a supplier's price (decisions 051 and 069, default `0`): the effective `cost` " +
    'is the larger of it and the cost of the first usable supplier link.',
);
const MinQty = QuantityBound.describe('The smallest quantity of one order (default `1`).');
const MaxQty = QuantityBound.describe('The largest quantity of one order (default `1`).');
const QtyOptions = z
  .array(z.number())
  .max(MAX_QTY_OPTIONS, `Use at most ${MAX_QTY_OPTIONS} pack sizes.`)
  .describe(
    `Fixed pack sizes: at most ${MAX_QTY_OPTIONS} whole numbers from 1 to ${MAX_QUANTITY}, no repeats; stored ascending. When ` +
      'set, `minQty` is the smallest and `maxQty` the largest pack (default `[]`).',
  );

/** `GET /admin/services`: the catalog with its worked-out figures. */
export const listServices = defineRoute({
  key: 'GET /admin/services',
  summary: 'List services',
  description:
    'Live services (archived ones are gone) with category, supplier chain and the figures worked out in SQL: `cost` is the ' +
    'effective cost, `floorPrice` = the cost (decision 081; `0.0001` while `allowBelowCost` is on, decision 083), `marginPct`, ' +
    "`belowFloor` and `allowBelowCost`; with the Catalog page's facts of " +
    'decision 060 (`attention`, the shop price, the shop page). Filters: `type`, `status`, `categoryId`, `belowFloor`, ' +
    '`needsAttention` (any reason of `attention` the caller may see), `hasSupplier` (an active supplier link), `supplierId` ' +
    "(the primary supplier: the first active link by priority, the row's `supplier`), `isListed` and `notOnShop` (an " +
    'enabled service that is not listed and that nothing blocks, `shopBlocked` null), `stockDelivery` (Delivered from code stock, ' +
    'decision 069: the Inventory menu lists the services with `stockDelivery=true`); they combine. `isListed` and ' +
    '`notOnShop` need `storefront:read`: `403 FORBIDDEN` without it, before anything is read. `q` is a case-insensitive ' +
    'contains over name, code and category name. Sorts: name (default), type, cost, basePrice, retailPrice (a service without ' +
    'a shop price last) and `sort`, the order merchants see: the category position, then the service `sort` (decision 063), then ' +
    'the name, in the direction asked for.',
  tags: ['services'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'catalog:read',
  query: listQuery({
    sorts: ['name', 'type', 'cost', 'basePrice', 'retailPrice', 'sort', 'id'],
    defaultSort: { field: 'name', order: 'asc' },
    filters: {
      type: { type: 'enum', values: SERVICE_TYPES, ops: ['eq', 'ne'] },
      status: { type: 'enum', values: ['active', 'disabled'], ops: ['eq', 'ne'] },
      categoryId: { type: 'id', ops: ['eq'] },
      belowFloor: { type: 'boolean' },
      needsAttention: { type: 'boolean' },
      hasSupplier: { type: 'boolean' },
      supplierId: { type: 'id', ops: ['eq'] },
      isListed: { type: 'boolean' },
      notOnShop: { type: 'boolean' },
      stockDelivery: { type: 'boolean' },
    },
    search: ['name', 'code', 'category.name'],
  }),
  success: { status: 200, schema: ServiceRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'VALIDATION_FAILED'],
  examples: { response: [SERVICE_EXAMPLE] },
});

/** `GET /admin/services/:id`: one service with its parts. */
export const showService = defineRoute({
  key: 'GET /admin/services/:id',
  summary: 'Show a service',
  description:
    'The list row plus the complete custom `fields` (in order), the option lists in `options` and the `groupPrices`, and, ' +
    'with `storefront:read`, `publishFailure` (decision 060). The replace-all dialogs start from this read.',
  tags: ['services'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'catalog:read',
  params: z.object({ id: zIdParam }),
  success: { status: 200, schema: ServiceDetailRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND'],
  examples: {
    response: {
      ...SERVICE_EXAMPLE,
      fields: [FIELD_EXAMPLE],
      options: [OPTION_EXAMPLE],
      groupPrices: [{ groupId: 3, price: '15.9000' }],
      publishFailure: null,
    },
  },
});

/** `POST /admin/services`: a new service. */
export const createService = defineRoute({
  key: 'POST /admin/services',
  summary: 'Create a service',
  description:
    'Starts `active`, `auto`, with a fixed price mode, the `block_open` duplicate rule and a cost ' +
    'of 0 until a supplier is linked or imported. The type must be the type of the category: `422` on `categoryId` ' +
    'otherwise. The optional `code` (decision 074) is what staff typed; left out, the server makes it: `IMEI-<id>`, `SRV-<id>`, ' +
    "`RMT-<id>`, `FILE-<id>` or `RENT-<id>` by the type, with the new service's own id (`-2`, `-3`, ... after it when a live service already holds " +
    'that code), and the answer, the stored row and the audit row `created service` carry it. A typed code that another live service ' +
    'has (ignoring case) is `409 CODE_TAKEN` on `code`. `basePrice` must be above zero. The optional `allowCancel`, `allowVerify` and `verifyWindowH` (0 to 720 hours, `0` = no window) switch on the ' +
    "merchant's cancel and verification of this service's orders; all three start off. The optional `minQty`, `maxQty` (whole, 1 " +
    'to 100000) and `qtyOptions` (at most 50 whole pack sizes, no repeats) say what one order may buy; they start at 1, 1 and ' +
    'none. A service sells a range or packs: with `qtyOptions` the server stores `minQty` as the smallest and `maxQty` as the ' +
    'largest pack and refuses a different one sent (`422` `packs_set`); without packs a `maxQty` under `minQty` is `422` ' +
    '`below_min` on `maxQty` (`above_max` on `minQty` when only `minQty` was sent). Every pack problem (`invalid_pack`, ' +
    '`duplicate_pack`) is on `qtyOptions`. The optional `stockDelivery` (default `false`) makes it a service delivered from code ' +
    'stock, and the optional `ownCost` (0 to 1000000000, default `0`) is its own cost: the effective `cost` starts equal to it (decision ' +
    '069). With `ownCost` sent, a `basePrice` under the floor it sets is `422` on `basePrice` with the code `below_floor`, as on a ' +
    'change. The values are in the audit row `created service`. An IMEI service is created with one custom field in the same ' +
    'transaction (decision 073): Name and label `IMEI`, type `imei`, required, the main input, first in the form, with the audit row ' +
    '`replaced custom fields of service`; staff may then change or remove it on the fields route.',
  tags: ['services'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'catalog:create',
  body: z.object({
    name: ServiceName,
    code: ServiceCode.optional().describe(
      'The code staff typed (unique ignoring case among live services). Left out, the server makes it: `IMEI-<id>`, `SRV-<id>`, `RMT-<id>`, `FILE-<id>` or `RENT-<id>` (decision 074, 087).',
    ),
    categoryId: zId,
    type: ServiceTypeField,
    slaMinutes: SlaMinutes,
    basePrice: PositiveMoney,
    allowCancel: AllowCancel.optional(),
    allowVerify: AllowVerify.optional(),
    verifyWindowH: VerifyWindowH.optional(),
    minQty: MinQty.optional(),
    maxQty: MaxQty.optional(),
    qtyOptions: QtyOptions.optional(),
    stockDelivery: StockDelivery.optional(),
    ownCost: OwnCost.optional(),
  }),
  success: { status: 201, schema: ServiceRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'VALIDATION_FAILED', 'CODE_TAKEN'],
  examples: {
    request: {
      name: 'AT&T USA Unlock',
      code: 'IMEI-ATT-USA',
      categoryId: 4,
      type: 'imei',
      slaMinutes: 1440,
      basePrice: '17.2800',
    },
    response: {
      ...SERVICE_EXAMPLE,
      cost: '0.0000',
      marginPct: '100.0000',
      floorPrice: '0.0001',
      minProfit: '0.0000',
      supplier: null,
      attention: ['no_supplier'],
      retailPrice: null,
      retailPriceSource: null,
      listingId: null,
      isListed: false,
    },
  },
});

/** `PATCH /admin/services/:id`: change some fields of a service. */
export const updateService = defineRoute({
  key: 'PATCH /admin/services/:id',
  summary: 'Change a service',
  description:
    'Only the keys sent change. Saving `basePrice` clears `costChangedFrom`. `minProfit` is accepted and counts for nothing ' +
    '(decision 081). A `basePrice` under the floor (the effective cost, or `0.0001` while `allowBelowCost` is on) or not above zero is `422` on `basePrice`. The category and type must agree (`422` on `categoryId`, or on `type` ' +
    'when only the type was sent). A code another live service has is `409 CODE_TAKEN`. `allowCancel`, `allowVerify` and ' +
    "`verifyWindowH` (0 to 720 hours, `0` = no window) set what a merchant may do with this service's orders. `minQty`, " +
    '`maxQty` and `qtyOptions` set what one order may buy; a key left out keeps its stored value, and when any of them is sent ' +
    'the whole rule is checked again (the same refusals as on create: `below_min`, `above_max`, `invalid_pack`, ' +
    '`duplicate_pack`, `packs_set`, all `422`). Packs are stored ascending and set `minQty` and `maxQty` to the smallest and ' +
    'largest pack. `qtyOptions: []` clears the packs; the service then sells the range `minQty..maxQty`, so send both in the ' +
    'same request (left out, the stored ones, the former smallest and largest pack, stay). Example body: `{ "qtyOptions": [5, ' +
    '10, 25] }`. The audit row `edited service` holds the three values before and after. ' +
    'Decision 069: `stockDelivery` turns "Delivered from code stock" on or off; `false` while the service has available codes is ' +
    '`422` on `stockDelivery` with the code `codes_in_stock` ("Void the N codes in stock first."). `ownCost` (0 to 1000000000) sets the ' +
    "service's own cost: the effective `cost` is worked out again and moves like a supplier cost change (`costChangedFrom` when it " +
    'rose, the floor, cached price lists); a `basePrice` sent with it is judged against the new floor. The ' +
    'audit row holds `ownCost` and `stockDelivery` before and after. ' +
    'Decision 083: `allowBelowCost` is the clearance switch. While on, the floor of every price of the service is `0.0001`: a ' +
    'price under the cost is saved, the resolver does not lift a price to the cost and the shop charges a typed price under it. ' +
    'Changing it needs `pricing:update` and an Owner (anyone else: `403 FORBIDDEN`, "Only an Owner can allow selling below the ' +
    'cost."; the value it already has, sent again, changes nothing). It is written before the floor check, so a `basePrice` sent ' +
    'with it is judged against the floor it sets. Turning it off raises, in the same transaction, every stored price of the service ' +
    "under its cost to the cost: the base price (unless one is sent), the merchant groups' prices, the client prices and the typed " +
    'shop price. Its own audit row, `allowed selling below cost for` or `stopped selling below cost for`, lists what was raised ' +
    '(`raisedTo`, and `raised` with the price each had before); a request that sends only the switch writes no `edited service` ' +
    'row. ' +
    'Decision 083 (one Active switch): `status` from `disabled` to `active` also puts the service on the shop, in the same ' +
    'transaction: its listing is switched on (audit row `listed on storefront`; a listing of a category the shop may not sell stays ' +
    'off), or, without a listing, the service goes into one automatic publish run that publishes it when it is ready (else ' +
    "`publishFailure` says why). `status: disabled` takes it off both: a disabled service's listing is locked off the shop. " +
    'Sending `basePrice`, `minProfit`, `ownCost` or `allowBelowCost` also needs `pricing:update` (`403 FORBIDDEN`, decisions 046, 069 ' +
    'and 083).',
  tags: ['services'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'catalog:update',
  params: z.object({ id: zIdParam }),
  body: z
    .object({
      name: ServiceName.optional(),
      code: ServiceCode.optional(),
      categoryId: zId.optional(),
      type: ServiceTypeField.optional(),
      slaMinutes: SlaMinutes.optional(),
      basePrice: PositiveMoney.optional(),
      minProfit: NonNegativeMoney.nullable().optional(),
      status: StatusField.optional(),
      executionMode: ExecutionModeField.optional(),
      allowCancel: AllowCancel.optional(),
      allowVerify: AllowVerify.optional(),
      verifyWindowH: VerifyWindowH.optional(),
      minQty: MinQty.optional(),
      maxQty: MaxQty.optional(),
      qtyOptions: QtyOptions.optional(),
      stockDelivery: StockDelivery.optional(),
      ownCost: OwnCost.optional(),
      allowBelowCost: z
        .boolean()
        .optional()
        .describe(
          'Clearance (decision 083): allow selling below the cost. Needs `pricing:update` and an Owner to change.',
        ),
    })
    .refine((body) => Object.values(body).some((value) => value !== undefined), 'Send at least one field to change.'),
  success: { status: 200, schema: ServiceRow },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND', 'VALIDATION_FAILED', 'CODE_TAKEN'],
  examples: { request: { basePrice: '18.0000' }, response: { ...SERVICE_EXAMPLE, basePrice: '18.0000' } },
});

/** `DELETE /admin/services/:id`: archive or delete a service. */
export const deleteService = defineRoute({
  key: 'DELETE /admin/services/:id',
  summary: 'Delete a service',
  description:
    'Answers `204` in both cases. A service that anything refers to (orders, supplier links, storefront listings, inventory ' +
    'codes, checkout sessions, help articles) is archived: disabled, hidden from every list and reader, its ' +
    'service pricing rules switched off, its history kept, its code freed. Any other service is deleted with its fields, ' +
    'options, prices and its service pricing rules. There is no restore route. The audit action is `archived service` or ' +
    '`deleted service`.',
  tags: ['services'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'catalog:delete',
  params: z.object({ id: zIdParam }),
  success: { status: 204 },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND'],
});

/** `PUT /admin/services/:id/fields`: replace the custom fields. */
export const replaceServiceFields = defineRoute({
  key: 'PUT /admin/services/:id/fields',
  summary: 'Replace the custom fields of a service',
  description:
    'The whole list in order (the index is the sort order); a field left out is deleted. One transaction. A row may carry the `key` ' +
    'of a field the service has (that is how a saved field is recognised and keeps its key for ever); a row without a key is a new ' +
    'field and the server makes its key from the name (lower snake case, `_2`, `_3` on a clash, `field` when nothing is left). ' +
    'The name is what a supplier receives in `CUSTOMFIELD`. `label` left out keeps the saved label of an existing field, an empty ' +
    'label stores the name, and a new field without a label gets the name. `isMainInput` left out keeps the saved value of an ' +
    'existing field and is `false` for a new one. On an IMEI service a list that leaves no field as the main input makes the first ' +
    'field named IMEI (any letter case) the main input; any other list is accepted for an IMEI service (renamed, another type, not ' +
    'required, no main input, no fields at all: decision 073). A field of type `imei` holds one IMEI (15 digits, Luhn). An unknown field type, an empty name or a pattern outside the supported form ' +
    '(decision 051: literals, classes, the escapes `\\d \\w \\s` and their capitals, groups that neither repeat nor nest, counts up to ' +
    '500, `^` and `$` at the ends, and a bound on the work of a 500-character value) is `422` on `fields.N.<name>`; so are an ' +
    'unknown or repeated key (`fields.N.key`), a name that an earlier field already has, ignoring letter case ' +
    '(`fields.N.name`), and a second main input (`fields.N.isMainInput`). An unknown or archived service is `404`.',
  tags: ['services'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'catalog:update',
  params: z.object({ id: zIdParam }),
  body: z.object({
    fields: z
      .array(
        z.object({
          key: z
            .string()
            .trim()
            .min(1, 'Enter a key.')
            .max(60, 'Use at most 60 characters.')
            .optional()
            .describe('The key of a saved field; left out for a new field.'),
          name: z.string().trim().min(1, 'Enter a name.').max(120, 'Use at most 120 characters.'),
          label: z.string().trim().max(120, 'Use at most 120 characters.').optional(),
          fieldType: z.enum(SERVICE_FIELD_TYPES, 'Choose a type.').describe(FIELD_TYPE_DESCRIPTION),
          required: z.boolean(),
          options: z.array(z.string().trim().min(1).max(200)).max(500),
          regex: z.string().max(500, 'Use at most 500 characters.'),
          isMainInput: z.boolean().optional(),
        }),
      )
      .max(100, 'A service can have at most 100 custom fields.'),
  }),
  success: { status: 200, schema: z.array(FieldRow) },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'NOT_FOUND', 'VALIDATION_FAILED'],
  examples: {
    request: {
      fields: [
        {
          name: 'IMEI',
          label: 'IMEI',
          fieldType: 'imei',
          required: true,
          options: [],
          regex: '',
          isMainInput: true,
        },
      ],
    },
    response: [FIELD_EXAMPLE],
  },
});
