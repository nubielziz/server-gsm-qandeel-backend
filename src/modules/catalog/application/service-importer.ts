// ServiceImporter: the catalog's writes for the supplier import of stage 6 (RESOLUTIONS orders-suppliers-10, catalog-9, B24): create a
// service (and its category and custom fields) from a supplier service, and set a service's cost. The suppliers module decides what
// to import and calls this inside its transaction; it never writes catalog tables itself.
import { Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { fieldNameKey } from '../../../common/field-names';
import type { DbExecutor } from '../../../infra/db';
import { type ServiceFieldType, type ServiceStatus, type ServiceType, serviceFields, services } from '../db/schema';
import { cleanGroupName, groupLookupName } from '../domain/category-name';
import { type QuantityRule, quantityRuleProblems } from '../domain/quantity-rule';
import { deliveryTimeText } from '../domain/service-figures';
import { categoriesByTypeAndName } from '../infra/category.repository';
import {
  insertFirstFieldRow,
  insertServiceRow,
  listFieldRows,
  lockLiveService,
  makeFirstFieldRow,
  replaceFieldRows,
} from '../infra/service.repository';
import { categoryOfName, findCategoryOfName } from './category-of-name';
import { firstFreeServiceCode } from './service-code';

/** A supplier service to bring into the catalog as a new service. */
export interface ImportedServiceInput {
  /** The supplier service's id: the service's code is `IMP-<id>` (then `-2`, `-3`, ... on a collision). */
  readonly supplierServiceId: number;
  readonly type: ServiceType;
  readonly name: string;
  /** The supplier's group text as stored: the category is found by it, else by its cleaned name, else made under the cleaned name (`Imported` when empty). */
  readonly group: string;
  /** The supplier's delivery time text, kept as the service's `delivery_time`. */
  readonly time: string;
  /** What the supplier charges for one unit, in USD (4 decimals). */
  readonly cost: string;
  /** The first price of the service: the item's cost, `0.0200` for a free item (`importPrice`, decision 091); staff may set any price from the cost up (decision 081). */
  readonly basePrice: string;
  readonly slaMinutes: number;
  /** The quantity rule the service starts with (feature 25): the supplier's, already normalised by the suppliers module. */
  readonly quantity: QuantityRule;
  /** The state the service starts in: `active` when omitted (the import's rule); the supplier quick add may ask for `disabled` (feature 26). */
  readonly status?: ServiceStatus;
  readonly fields: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly fieldType: ServiceFieldType;
    readonly options: string[];
    readonly required: boolean;
    /** The field's Name (decision 065): what the supplier receives in CUSTOMFIELD; unique in the service ignoring letter case. */
    readonly supplierKey: string;
    /** The field is the supplier's main box: its value travels as the Dhru `IMEI` parameter (decision 065). At most one per service. */
    readonly isMainInput: boolean;
    /** The pattern a value must match, `''` for none (the supplier's main box has one: decision 042). */
    readonly regex: string;
  }>;
}

/** A new service's type and supplier group text, as {@link ServiceImporter.categoriesForGroups} reads them. */
export interface GroupOfService {
  readonly type: ServiceType;
  /** The supplier's group text as stored (`supplier_services.remote_group`). */
  readonly group: string;
}

/**
 * The category `create` puts a new service in: the category it finds (`id` set), or the name it makes one under (`id` `null`: no
 * category of that type has the name yet).
 */
export interface GroupCategory {
  readonly id: number | null;
  readonly name: string;
}

/** The supplier's main box to put first on an IMEI service (decisions 042, 065 and 085): a required text field flagged as the main input. */
export interface AdoptedField {
  readonly key: string;
  readonly label: string;
  readonly fieldType: ServiceFieldType;
  readonly options: string[];
  readonly required: boolean;
  /** The field's Name: never sent (the box travels as `IMEI`), but unique in the service ignoring letter case. */
  readonly supplierKey: string;
  /** True for the box (what `mainInputField` makes); `adoptMainInput` always writes the field as the service's main input. */
  readonly isMainInput: boolean;
  readonly regex: string;
}

/** What {@link ServiceImporter.adoptMainInput} changed (decision 085: the fields only; the type and the group stay). */
export interface AdoptedService {
  readonly serviceId: number;
  /** The service's name, for the audit row. */
  readonly name: string;
  /** The main-input field that became the box, as it was before (decision 071), or `null` when the box was inserted as a new field. */
  readonly replaced: { readonly key: string; readonly name: string; readonly label: string } | null;
}

/** The longest delivery time text a service keeps. */
const MAX_DELIVERY_TEXT = 80;

/**
 * Writes imported services into the catalog.
 *
 * Why: orders-suppliers-10 (with B24 and catalog-9): a new item becomes an active, automatic, fixed-price service with the
 * `POST /admin/services` defaults, a category found or created by (type, name), the item's cost as `base_price` (`importPrice`, decision 091: no profit added) and the
 * supplier's custom fields as service fields. It also starts with the quantity rule the supplier states (feature 25, B213), written
 * at creation only: a later import or sync never touches a service's quantities. The service starts `active` unless the caller asks
 * for `disabled` (the supplier quick add, feature 26). The caller recomputes the effective cost and
 * moves the catalog price version afterwards. A changed item only has its cost set here.
 *
 * It also adopts the supplier's main box on an IMEI service whose main input is still an IMEI (`adoptMainInput`, decisions 042, 071 and
 * 085: the fields only) and makes the fields its supplier requires required (`requireFields`), both for the supplier sync (feature 33).
 *
 * The category of a new service is found by the supplier's raw group text, then by the cleaned name (`cleanGroupName`), and created under
 * the cleaned name when neither exists (plan 31 section 3.5).
 *
 * Side effects: inserts `service_categories` (when the group has none yet), `services` and `service_fields`; updates
 * `services.cost`; the adoption updates `service_fields` (decision 085: never the type or the category); `requireFields` updates
 * `service_fields.required`. No audit row: the supplier module's use case writes them.
 */
@Injectable()
export class ServiceImporter {
  /**
   * Creates a service from a supplier service.
   *
   * @param tx the import's transaction
   * @param input what the supplier service says
   * @returns the new service's id, the code it got and whether its category had to be created
   * @throws {Error} when `input.quantity` breaks the quantity rule (a programming error: the caller normalises it)
   */
  async create(
    tx: DbExecutor,
    input: ImportedServiceInput,
  ): Promise<{ serviceId: number; code: string; categoryCreated: boolean }> {
    const problems = quantityRuleProblems(input.quantity);
    if (problems.length > 0) throw new Error(`The imported quantity rule is invalid: ${problems.join('; ')}`);
    const category = await this.categoryForGroup(tx, input.type, input.group);
    const code = await firstFreeServiceCode(tx, `IMP-${input.supplierServiceId}`);
    const service = await insertServiceRow(tx, {
      categoryId: category.id,
      type: input.type,
      name: input.name,
      deliveryTime:
        input.time.trim() === '' ? deliveryTimeText(input.slaMinutes) : input.time.trim().slice(0, MAX_DELIVERY_TEXT),
      status: input.status ?? 'active',
      fulfillment: 'auto',
      priceMode: 'fixed',
      duplicateRule: 'block_open',
      basePrice: input.basePrice,
      cost: input.cost,
      effectiveCost: input.cost,
      code,
      slaMinutes: input.slaMinutes,
      minQty: input.quantity.minQty,
      maxQty: input.quantity.maxQty,
      qtyOptions: input.quantity.qtyOptions,
    });
    if (input.fields.length > 0) {
      await replaceFieldRows(
        tx,
        service.id,
        input.fields.map((field) => ({
          key: field.key,
          label: field.label,
          fieldType: field.fieldType,
          options: field.options,
          required: field.required,
          regex: field.regex,
          supplierKey: field.supplierKey,
          isMainInput: field.isMainInput,
        })),
      );
    }
    return { serviceId: service.id, code, categoryCreated: category.created };
  }

  /**
   * Tells, without writing anything, which category `create` would put each new service in.
   *
   * Why: decision 063: the preview of a supplier import names the category of every new service exactly. The lookups are the ones
   * `create` makes (the raw group text, then the cleaned name, by type and name ignoring case), so the preview names the category the
   * import finds, or the cleaned name it would make one under. Two services of one group get the same answer, as the import puts them
   * in one category. A category made or renamed between the preview and the import is the import's to see.
   *
   * Side effects: none (one read of `service_categories`).
   *
   * @param db the database or a transaction
   * @param wanted the type and the supplier group of each new service (at most the 500 services of a request)
   * @returns one answer per entry of `wanted`, in its order
   */
  async categoriesForGroups(db: DbExecutor, wanted: readonly GroupOfService[]): Promise<GroupCategory[]> {
    const names = wanted.map(({ type, group }) => ({
      type,
      raw: groupLookupName(group),
      cleaned: cleanGroupName(group),
    }));
    // Two lookups per service, in the order `create` makes them: lookup 2n is the raw text, 2n + 1 the cleaned name.
    const hits = await categoriesByTypeAndName(
      db,
      names.flatMap(({ type, raw, cleaned }) => [
        { type, name: raw },
        { type, name: cleaned },
      ]),
    );
    const byLookup = new Map(hits.map((hit) => [hit.lookup, hit]));
    return names.map(({ cleaned }, index) => {
      const hit = byLookup.get(2 * index) ?? byLookup.get(2 * index + 1);
      return hit === undefined ? { id: null, name: cleaned } : { id: hit.id, name: hit.name };
    });
  }

  /**
   * Sets a service's cost (the supplier's price changed).
   *
   * @param tx the import's transaction
   * @param serviceId the service
   * @param cost the new cost in USD, 4 decimals
   */
  async setCost(tx: DbExecutor, serviceId: number, cost: string): Promise<void> {
    await tx.update(services).set({ cost }).where(eq(services.id, serviceId));
  }

  /**
   * Makes the supplier's main box the first, main-input field of an IMEI service.
   *
   * Why: decisions 042, 071 and 085 (feature 33): a service imported from a supplier service whose main box is not an IMEI (an ECID, a
   * serial number) before the import took that box has the IMEI field of decision 071 as its main input, which refuses every value its
   * supplier takes. The supplier sync adopts the box: when the service has a main-input field, that field becomes the box in full
   * (`replaces`): it keeps its key and its id and takes the box's Name, label, type (text), options (none), pattern and `required`; without
   * one the box is inserted as a new first field (the other fields keep their keys and their order behind it). Decision 085: the service
   * keeps its supplier's kind: its type (`imei`), its group, price, cost, status, quantity, SLA, links and listing stay; only its fields
   * change, as after a staff save of the fields (`PUT /admin/services/:id/fields`), so nothing is written for the search index (it holds
   * no field) and no price version moves. The caller writes the audit row.
   *
   * Side effects: locks the service row; updates `service_fields` (sorts, and one new row or the values of the replaced field).
   *
   * @param tx the sync's transaction
   * @param input the service, the field to put first and `replaces`: the key of the main-input field that becomes the box (then
   *   `field.key` is that key), omitted or `null` to insert the box as a new field
   * @returns what changed, or `null` when the service is not adoptable any more (archived, not `imei`, its main-input field is not the
   *   one `replaces` names, or another field has the box's key or its Name, ignoring letter case): nothing is written then
   */
  async adoptMainInput(
    tx: DbExecutor,
    input: { readonly serviceId: number; readonly field: AdoptedField; readonly replaces?: string | null },
  ): Promise<AdoptedService | null> {
    const service = await lockLiveService(tx, input.serviceId);
    if (!service || service.type !== 'imei') return null;
    const fields = await listFieldRows(tx, service.id);
    // Decision 065: the box is the field flagged as the main input, at most one per service. Decision 071: the caller names the flagged
    // field it turns into the box; a service whose flagged field is another one (staff changed it since the read) is left alone.
    const flagged = fields.find((field) => field.isMainInput);
    const replaces = input.replaces ?? null;
    if (replaces === null ? flagged !== undefined : flagged?.key !== replaces || input.field.key !== replaces)
      return null;
    // A key or a Name (ignoring case) that another field holds cannot be written (the unique indexes would refuse it), so the service
    // is left alone and the next sync reads it again.
    const others = fields.filter((field) => field !== flagged);
    if (others.some((field) => field.key === input.field.key)) return null;
    const wantedName = fieldNameKey(input.field.supplierKey);
    if (others.some((field) => fieldNameKey(field.supplierKey) === wantedName)) return null;

    if (flagged === undefined) {
      await insertFirstFieldRow(tx, service.id, {
        key: input.field.key,
        label: input.field.label,
        fieldType: input.field.fieldType,
        options: input.field.options,
        required: input.field.required,
        regex: input.field.regex,
        supplierKey: input.field.supplierKey,
        isMainInput: true,
      });
    } else {
      // The box in full (decision 071): a flagged field that was a number or a list would refuse the ECID or serial the supplier takes.
      await makeFirstFieldRow(tx, service.id, flagged.id, {
        label: input.field.label,
        fieldType: input.field.fieldType,
        options: input.field.options,
        required: input.field.required,
        regex: input.field.regex,
        supplierKey: input.field.supplierKey,
      });
    }
    return {
      serviceId: service.id,
      name: service.name,
      replaced: flagged === undefined ? null : { key: flagged.key, name: flagged.supplierKey, label: flagged.label },
    };
  }

  /**
   * Makes some of a service's fields required.
   *
   * Why: feature 33 (second review round): the import read a Dhru Fusion site's `"required": "on"` as optional, so buyers could leave
   * out what the supplier demands and the supplier refused the order. The supplier sync repairs the services made before: only
   * `required` changes (label, type, options, pattern, sort and key stay), and a field is never made optional here. Like a staff save of
   * the fields (`PUT /admin/services/:id/fields`), it writes nothing for the shop or the search index: neither holds a field's
   * `required`.
   *
   * Side effects: locks the service row; updates `service_fields.required`. No audit row: the caller writes it.
   *
   * @param tx the sync's transaction
   * @param input the service and the keys of the fields to make required
   * @returns the keys that changed, in the service's field order (empty when the service is archived or gone, or every field already
   *   was required)
   */
  async requireFields(
    tx: DbExecutor,
    input: { readonly serviceId: number; readonly keys: readonly string[] },
  ): Promise<string[]> {
    if (input.keys.length === 0) return [];
    const service = await lockLiveService(tx, input.serviceId);
    if (!service) return [];
    const wanted = new Set(input.keys);
    const optional = (await listFieldRows(tx, service.id)).filter((field) => !field.required && wanted.has(field.key));
    if (optional.length === 0) return [];
    await tx
      .update(serviceFields)
      .set({ required: true })
      .where(
        and(
          eq(serviceFields.serviceId, service.id),
          inArray(
            serviceFields.id,
            optional.map((field) => field.id),
          ),
        ),
      );
    return optional.map((field) => field.key);
  }

  /**
   * The category of a new service from its supplier group: found by the raw group text, else by the cleaned name, else created under the
   * cleaned name (plan 31 section 3.5, "Category names").
   *
   * Why: the raw text comes first, which is the lookup this importer always made, so a group whose category an earlier import made under the
   * raw text (`&amp;` and all) keeps getting its services, and none are split between two categories. Only a category made from now on
   * carries the cleaned name; the picker's import and the quick add both come through here.
   */
  private async categoryForGroup(
    tx: DbExecutor,
    type: ServiceType,
    group: string,
  ): Promise<{ id: number; created: boolean }> {
    const byRaw = await findCategoryOfName(tx, type, groupLookupName(group));
    if (byRaw !== undefined) return { id: byRaw, created: false };
    return categoryOfName(tx, type, cleanGroupName(group));
  }
}
