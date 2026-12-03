// MerchantApiCatalog: the catalog as Dhru shows it (map domain B, stage 7): the `imeiservicelist` action. It remembers the prices it
// showed (user rule 9).
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { CLOCK, type Clock } from '../../../common/clock';
import { DhruGateway } from '../../../common/dhru';
import { AppError } from '../../../common/errors';
import { DbService } from '../../../infra/db';
import { dhruServiceList } from '../contracts/dhru-services.contracts';
import type { Service, ServiceField, ServiceFieldType, ServiceType } from '../db/schema';
import { merchantOf } from '../infra/foreign-reads.repository';
import { listFieldRowsOf } from '../infra/service.repository';
import { ListedPrices } from './listed-prices';
import { type CatalogEntry, type CatalogMerchant, MerchantCatalog } from './merchant-catalog';

/** The `LIST` of the Dhru service list as the contract describes it. */
type DhruList = z.input<(typeof dhruServiceList)['success']>['LIST'];

/** The currency every catalog price is shown in. */
const CURRENCY = 'USD';

/** The `Requires.*` flags of the Dhru standard; a service says `None` unless its `requires` description says otherwise. */
const REQUIRES_FLAGS = [
  'Network',
  'Mobile',
  'Provider',
  'PIN',
  'KBH',
  'MEP',
  'PRD',
  'Type',
  'Locks',
  'SN',
  'SecRO',
  'Reference',
] as const;

/**
 * Our field types as the Dhru standard names them; Dhru has no IMEI field type, so an `imei` field is a `text` field (decision 073), and
 * the check types of decision 076 are `text` fields too but an `imei_bulk` list, a `textarea` (one IMEI per line).
 */
const DHRU_FIELD_TYPES: Readonly<Record<ServiceFieldType, 'text' | 'textarea' | 'dropdown'>> = {
  text: 'text',
  number: 'text',
  select: 'dropdown',
  textarea: 'textarea',
  imei: 'text',
  imei_bulk: 'textarea',
  imeisv: 'text',
  serial: 'text',
  iccid: 'text',
  eid: 'text',
  meid: 'text',
  ecid: 'text',
  mac_address: 'text',
  mi_lock_code: 'text',
  box_sn: 'text',
};

/**
 * The Dhru group a service type belongs to (file services are not part of `imeiservicelist`).
 *
 * Why: decision 087: a `rent` service is listed in the SERVER group, exactly as a `server` one (Dhru has no fourth kind); a client reads
 * it as a server service and orders it with the `SERVER` rules.
 */
const DHRU_TYPES: Readonly<Partial<Record<ServiceType, 'IMEI' | 'SERVER' | 'REMOTE'>>> = {
  imei: 'IMEI',
  server: 'SERVER',
  remote: 'REMOTE',
  rent: 'SERVER',
};

/** Labels that only say IMEI, after lower-casing and dropping everything but letters and digits (the suppliers' reading of a box's name). */
const IMEI_ONLY_LABELS: ReadonlySet<string> = new Set(['imei', 'imeino', 'imeinumber']);

/** The pattern the supplier import builds from a supplier box's lengths (`^.{min,max}$`, decision 042): the lengths are read back from it. */
const LENGTH_PATTERN = /^\^\.\{(\d{1,9}),(\d{1,9})\}\$$/;

/** The Dhru Fusion `CUSTOM` block of a service: the main box a buyer types into instead of an IMEI. */
type DhruMainBox = NonNullable<DhruList[string]['SERVICES'][string]['CUSTOM']>;

/**
 * Builds the Dhru Fusion `CUSTOM` block of an IMEI service whose main input is not an IMEI.
 *
 * Why: decision 085 (review): an `imei` service keeps its supplier's kind, and its main input may be a serial number or an ECID. The list
 * leaves the main-input field out of `Requires.Custom` (it travels as `IMEI`), so without this block a Dhru Fusion client would draw an
 * IMEI box and check an IMEI. The block is written the way a Dhru Fusion supplier writes it and the suppliers module reads it
 * (`supplierMainInput`): `allow` on, `customname` the field's label, `customlen`/`maxlength` the lengths of the pattern the import
 * built (`^.{min,max}$`), else `''`. Our own pattern is never sent (`regex` is `''`): the order path judges the value by the field.
 * No block for a service of another type, without a main-input field, with one of type `imei` or `imei_bulk` (a list of IMEIs is still
 * an IMEI box), or labelled only IMEI.
 *
 * @param service the service
 * @param fields its custom fields
 * @returns the block, or `undefined` when the service's main box is an IMEI
 */
function mainBoxOf(service: Service, fields: readonly ServiceField[]): DhruMainBox | undefined {
  if (service.type !== 'imei') return undefined;
  const box = fields.find((field) => field.isMainInput);
  if (box === undefined || box.fieldType === 'imei' || box.fieldType === 'imei_bulk') return undefined;
  const label = box.label.replace(/\s+/g, ' ').trim();
  if (label === '' || IMEI_ONLY_LABELS.has(label.toLowerCase().replace(/[^a-z0-9]/g, ''))) return undefined;
  const lengths = LENGTH_PATTERN.exec(box.regex.trim());
  return {
    allow: '1',
    bulk: '0',
    customname: label,
    custominfo: '',
    customlen: lengths?.[1] ?? '',
    maxlength: lengths?.[2] ?? '',
    isalpha: '0',
    regex: '',
  };
}

/**
 * Builds the `Requires.*` entries of one service for the Dhru list.
 *
 * @param service the service
 * @param fields its custom fields in order
 * @returns the twelve flags, the custom field descriptions
 */
function requiresOf(service: Service, fields: readonly ServiceField[]): Record<string, unknown> {
  const stored: Record<string, unknown> = service.requires;
  const out: Record<string, unknown> = {};
  for (const flag of REQUIRES_FLAGS) {
    const value = stored[flag];
    out[`Requires.${flag}`] = typeof value === 'string' && value !== '' ? value : 'None';
  }
  out['Requires.Custom'] = fields
    // The IMEI of an IMEI service is the order's own input (`IMEI`), not a custom field a client has to draw again.
    .filter((field) => !(service.type === 'imei' && field.isMainInput))
    .map((field) => ({
      // The Dhru kind of the service, so a rent service reads `serviceserver` as a server one does (decision 087).
      type: `service${(DHRU_TYPES[service.type] ?? service.type).toLowerCase()}`,
      // The field's Name: what `CUSTOMFIELD` takes (an incoming order also accepts the hidden key, decision 065).
      fieldname: field.supplierKey,
      fieldtype: DHRU_FIELD_TYPES[field.fieldType],
      description: field.label,
      fieldoptions: field.fieldType === 'select' ? field.options.join(',') : '',
      required: field.required ? 1 : 0,
    }));
  return out;
}

/**
 * Serves the merchant's catalog to Dhru.
 *
 * Why: the map's `imeiservicelist` row: a Dhru client lists what it may order at its own prices. Visibility and prices are the
 * portal's (B159: live and active services in an active category open to the merchant's group; the one price resolver); the list differs
 * only in shape. Every price shown is remembered (user rule 9, B158), so the order path can refuse an order that costs much more than
 * what was listed. The list is not cached: a price list is never the truth for a charge (the order path prices again), but staleness
 * here would show an old price after a change, and the version key (`CatalogPriceVersion.versioned`) is how a cache would stay honest
 * if the cost of this read ever asks for one.
 *
 * Side effects: writes `listed_prices` (only when a price changed); it binds `imeiservicelist` to the Dhru gateway at start.
 *
 * @see docs/contract/MISMATCHES.md (B117, B158, B159)
 */
@Injectable()
export class MerchantApiCatalog implements OnModuleInit {
  constructor(
    private readonly db: DbService,
    private readonly catalog: MerchantCatalog,
    private readonly listedPrices: ListedPrices,
    private readonly gateway: DhruGateway,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Binds `imeiservicelist` to the Dhru gateway. */
  onModuleInit(): void {
    this.gateway.bind(dhruServiceList, async ({ caller }) => ({
      MESSAGE: 'IMEI Service List' as const,
      LIST: await this.dhruList(caller.clientId),
    }));
  }

  /**
   * Builds the Dhru `LIST`: the merchant's IMEI, server (rent included, decision 087) and remote services grouped by category.
   *
   * @param clientId the merchant behind the API key
   * @returns the groups by name, each with its services by id
   */
  async dhruList(clientId: number): Promise<DhruList> {
    const merchant = await this.merchantFor(clientId);
    const entries = (await this.catalog.all(this.db.db, merchant)).filter((entry) => DHRU_TYPES[entry.service.type]);
    const fields = await listFieldRowsOf(
      this.db.db,
      entries.map((entry) => entry.service.id),
    );
    await this.remember(clientId, entries);
    const list: DhruList = {};
    const keyOfCategory = new Map<number, string>();
    for (const entry of entries) {
      const { service, category } = entry;
      const serviceFields = fields.get(service.id) ?? [];
      const box = mainBoxOf(service, serviceFields);
      let key = keyOfCategory.get(category.id);
      if (key === undefined) {
        // Two categories may share a name (one per service type): the group key stays unique.
        key = list[category.name] === undefined ? category.name : `${category.name} (${DHRU_TYPES[service.type]})`;
        keyOfCategory.set(category.id, key);
        list[key] = { GROUPNAME: category.name, GROUPTYPE: DHRU_TYPES[service.type]!, SERVICES: {} };
      }
      list[key]!.SERVICES[String(service.id)] = {
        SERVICEID: String(service.id),
        SERVICETYPE: DHRU_TYPES[service.type],
        SERVICENAME: service.name,
        CREDIT: entry.price.toWire(),
        INFO: service.info,
        TIME: service.deliveryTime,
        QNT: service.maxQty > service.minQty || service.qtyOptions.length > 0 ? '1' : '0',
        QNTOPTIONS: service.qtyOptions.join(','),
        MINQNT: String(service.minQty),
        MAXQNT: String(service.maxQty),
        ...requiresOf(service, serviceFields),
        ...(box === undefined ? {} : { CUSTOM: box }),
        // The `Requires.*` keys are built from a list of names; the gateway checks the whole entry against the contract's schema.
      } as DhruList[string]['SERVICES'][string];
    }
    return list;
  }

  private async merchantFor(clientId: number): Promise<CatalogMerchant> {
    const merchant = await merchantOf(this.db.db, clientId);
    if (!merchant) throw new AppError('UNAUTHORIZED');
    return { clientId, groupId: merchant.groupId };
  }

  private async remember(clientId: number, entries: readonly CatalogEntry[]): Promise<void> {
    await this.listedPrices.record(
      this.db.db,
      clientId,
      entries.map((entry) => ({ serviceId: entry.service.id, price: entry.price })),
      this.clock.now(),
      CURRENCY,
    );
  }
}
