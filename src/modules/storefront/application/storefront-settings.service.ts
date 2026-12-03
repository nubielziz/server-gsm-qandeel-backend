// StorefrontSettingsService: changes the storefront settings (feature 16, map `PATCH /admin/storefront/settings`; decision 088 adds the shop
// settings): validates each key, writes the settings rows, audits each change and answers the settings as they are now.
import { Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors';
import { DbService } from '../../../infra/db';
import type { ServiceType } from '../../catalog';
import { type PermissionHolder, requirePermission } from '../../identity';
import { AuditService, SettingsReader, SettingsService } from '../../platform';
import {
  type BOOLEAN_POLICIES,
  type ContactKey,
  type NUMBER_POLICIES,
  STOREFRONT_SETTING_KEYS,
  STOREFRONT_SETTING_LABELS,
  type StorefrontSettingKey,
  type StorefrontSettingValue,
  isPolicyKey,
  isStorefrontSettingKey,
  policyProblem,
  readSettingValue,
  storedSettingValue,
} from '../domain/policy-rules';

/** The settings as the route answers: only the keys that have a value. */
export type PolicyValues = Partial<Record<(typeof BOOLEAN_POLICIES)[number] | 'helpCenter', boolean>> &
  Partial<Record<(typeof NUMBER_POLICIES)[number], number>> &
  Partial<Record<ContactKey, string>> & { hiddenServiceTypes?: ServiceType[] };

/**
 * The audit words of a write. A policy keeps the demo's words (`turned on policy` / `turned off policy` for a switch, `changed policy` for a
 * number); a shop setting of decision 088 says `setting` instead (`turned on setting`, `turned off setting`, `changed setting`).
 */
function settingAction(key: StorefrontSettingKey, value: StorefrontSettingValue): string {
  const noun = isPolicyKey(key) ? 'policy' : 'setting';
  return typeof value === 'boolean' ? `turned ${value ? 'on' : 'off'} ${noun}` : `changed ${noun}`;
}

/** Whether two JSON values are the same (the settings column is `jsonb`: a list keeps its order). */
function sameValue(before: unknown, after: unknown): boolean {
  return JSON.stringify(before) === JSON.stringify(after);
}

/**
 * Changes the storefront settings.
 *
 * Why: ANSWERS settings Q1 and B68: the Policies tab writes one key per call (a switch at once, a number on blur) to the flat keys of the settings
 * table; the route accepts only the storefront setting keys (any other key is `422` on that key) and answers just those keys with their values
 * after the change, which `GET /admin/settings` shows too. Decision 088 adds six keys the same way: `helpCenter`, `hiddenServiceTypes` and the
 * four contact details (`contactTelegram`, `contactFacebook`, `contactEmail`, `contactPhone`); texts are stored trimmed and the hidden types in
 * the order of `SERVICE_TYPES`. Every changed key writes its own audit row (`turned on policy`, `turned off policy`, `changed policy`; `turned on
 * setting`, `turned off setting`, `changed setting` for the six). `require3ds` is also the risk rule of the same name: the risk module reads
 * and writes this same `settings` row (no copy), so a change here shows on `GET /admin/risk/rules` and a change there shows here.
 *
 * Side effects: upserts `settings` rows and writes one `audit_logs` row per changed key, in one transaction; clears the settings snapshot after
 * the commit, so the shop reads the new values at once (`StorefrontShopSettings`; the shop's own short caches aside).
 *
 * @see docs/contract/endpoints/storefront.md (PATCH /admin/storefront/settings)
 * @see docs/decisions/088-shop-settings-help-types-contact.md
 */
@Injectable()
export class StorefrontSettingsService {
  constructor(
    private readonly db: DbService,
    private readonly settings: SettingsService,
    private readonly reader: SettingsReader,
    private readonly audit: AuditService,
  ) {}

  /**
   * Changes storefront settings.
   *
   * @param caller the signed-in staff member (`require3ds` also needs `risk:*`, decision 046)
   * @param patch the flat object the console sent
   * @returns the settings that have a value, after the change
   * @throws {AppError} `FORBIDDEN` (403: `require3ds` is in the body and the caller lacks `risk:*`); `VALIDATION_FAILED` (422) with one
   *   `errors[]` item per refused key (`field` = the key), or for an empty body
   */
  async update(caller: PermissionHolder, patch: Readonly<Record<string, unknown>>): Promise<PolicyValues> {
    // `require3ds` is also a risk rule: it is changed with the permission of the risk rules (decision 046).
    if (Object.hasOwn(patch, 'require3ds')) requirePermission(caller, 'risk:*');
    const keys = Object.keys(patch);
    if (keys.length === 0) {
      throw new AppError('VALIDATION_FAILED', {
        errors: [{ field: 'body', code: 'empty', message: 'Send at least one setting.' }],
      });
    }
    const problems = keys.flatMap((key) => {
      const message = policyProblem(key, patch[key]);
      return message === undefined ? [] : [{ field: key, code: 'invalid', message }];
    });
    if (problems.length > 0)
      throw new AppError('VALIDATION_FAILED', { detail: problems[0]!.message, errors: problems });
    return this.db.runInTransaction(async (work) => {
      const sent = keys.filter(isStorefrontSettingKey);
      let changed = 0;
      for (const key of sent) {
        const value = storedSettingValue(key, patch[key]);
        const before = await this.settings.set(work.tx, key, value);
        if (sameValue(before, value)) continue;
        changed += 1;
        await this.audit.record(work.tx, {
          action: settingAction(key, value),
          entityType: 'setting',
          entityLabel: STOREFRONT_SETTING_LABELS[key],
          before: { [key]: before ?? null },
          after: { [key]: value },
        });
      }
      const first = sent[0];
      if (changed === 0 && first !== undefined) {
        // Every value was already stored (the same save twice): nothing changed but one audit entry, because every staff write leaves
        // one (the platform's audit enforcement) and the log should show the request was made, as the support inbox does.
        const value = storedSettingValue(first, patch[first]);
        await this.audit.record(work.tx, {
          action: settingAction(first, value),
          entityType: 'setting',
          entityLabel: STOREFRONT_SETTING_LABELS[first],
          before: { [first]: value },
          after: { [first]: value },
        });
      }
      work.afterCommit(() => this.reader.invalidate());
      return this.read(work.tx);
    });
  }

  private async read(tx: Parameters<SettingsService['get']>[1]): Promise<PolicyValues> {
    const values: Record<string, StorefrontSettingValue> = {};
    for (const key of STOREFRONT_SETTING_KEYS) {
      const value = readSettingValue(key, await this.settings.get(key, tx));
      if (value !== undefined) values[key] = value;
    }
    return values;
  }
}
