// The storefront settings `PATCH /admin/storefront/settings` writes: the five policies of the console's Policies tab (feature 16) and the six
// shop settings of decision 088 (the Help Center switch, the hidden service types, four contact details). Their keys, labels, kinds, the
// check each value must pass and how a stored value is read back. Pure; the route writes them as flat keys of the settings table.
import { z } from 'zod';
import { SERVICE_TYPES, type ServiceType } from '../../catalog';

/** The yes/no policies. */
export const BOOLEAN_POLICIES = ['guestCheckout', 'require3ds', 'withdrawalWaiver', 'autoRefundFailed'] as const;

/** The policies that are a number of hours. */
export const NUMBER_POLICIES = ['refundHoursBeforeDispatch'] as const;

/** Every policy key, in the order of the console's rows. */
export const POLICY_KEYS = [...BOOLEAN_POLICIES, ...NUMBER_POLICIES] as const;

/** One policy key. */
export type PolicyKey = (typeof POLICY_KEYS)[number];

/** The words the audit log prints for a policy (the demo's `POLICY_LABEL`, the console's row labels for the numbers). */
export const POLICY_LABELS: Readonly<Record<PolicyKey, string>> = {
  guestCheckout: 'Guest checkout',
  require3ds: 'Require 3D Secure',
  withdrawalWaiver: 'Ask for withdrawal waiver at checkout',
  autoRefundFailed: 'Auto-refund failed unlocks',
  refundHoursBeforeDispatch: 'Free cancellation window',
};

/** The four contact details of the shop footer (decision 088), each a text that `''` clears. */
export const CONTACT_KEYS = ['contactTelegram', 'contactFacebook', 'contactEmail', 'contactPhone'] as const;

/** One contact detail key. */
export type ContactKey = (typeof CONTACT_KEYS)[number];

/** The shop settings of decision 088: the Help Center switch, the hidden service types and the contact details. */
export const SHOP_SETTING_KEYS = ['helpCenter', 'hiddenServiceTypes', ...CONTACT_KEYS] as const;

/** One shop setting key. */
export type ShopSettingKey = (typeof SHOP_SETTING_KEYS)[number];

/** Every key `PATCH /admin/storefront/settings` accepts: the five policies, then the six shop settings. */
export const STOREFRONT_SETTING_KEYS = [...POLICY_KEYS, ...SHOP_SETTING_KEYS] as const;

/** One key of the storefront settings route. */
export type StorefrontSettingKey = (typeof STOREFRONT_SETTING_KEYS)[number];

/** The words the audit log prints for each key of the route (decision 088 adds the six shop settings to the policies'). */
export const STOREFRONT_SETTING_LABELS: Readonly<Record<StorefrontSettingKey, string>> = {
  ...POLICY_LABELS,
  helpCenter: 'Help Center',
  hiddenServiceTypes: 'Hidden service types',
  contactTelegram: 'Contact: Telegram',
  contactFacebook: 'Contact: Facebook',
  contactEmail: 'Contact: email',
  contactPhone: 'Contact: phone',
};

/** A value of the route as it is stored and answered. */
export type StorefrontSettingValue = boolean | number | string | ServiceType[];

/**
 * Tells whether a key is one of the five policies.
 *
 * @param key the key as sent
 * @returns true for a policy key
 */
export function isPolicyKey(key: string): key is PolicyKey {
  return (POLICY_KEYS as readonly string[]).includes(key);
}

/**
 * Tells whether a key is one the storefront settings route writes: a policy or a shop setting of decision 088.
 *
 * @param key the key as sent
 * @returns true for one of the eleven keys
 */
export function isStorefrontSettingKey(key: string): key is StorefrontSettingKey {
  return (STOREFRONT_SETTING_KEYS as readonly string[]).includes(key);
}

const integerProblem = (value: unknown, min: number, max: number): string | undefined =>
  typeof value !== 'number' || !Number.isInteger(value)
    ? 'Use a whole number.'
    : value < min || value > max
      ? `Use a number from ${min} to ${max}.`
      : undefined;

/** The longest contact link (Telegram, Facebook). */
const MAX_LINK_LENGTH = 200;
/** The longest email address (RFC 5321's path limit, as the customer email field). */
const MAX_EMAIL_LENGTH = 254;
/** The longest phone number as typed, spaces and hyphens included. */
const MAX_PHONE_LENGTH = 30;

/** The hosts a Telegram contact link may name. */
const TELEGRAM_HOSTS: ReadonlySet<string> = new Set(['t.me', 'telegram.me']);
/** The hosts a Facebook contact link may name. */
const FACEBOOK_HOSTS: ReadonlySet<string> = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'fb.com',
  'www.fb.com',
  'fb.me',
]);

/** The repo's email check (the one of the customer and checkout email fields). */
const EMAIL = z.email();

/**
 * The shape of a phone number: an optional `+`, then groups of digits with one space or hyphen between two groups. Each group is
 * maximal and a separator is required between groups, so the expression cannot backtrack; the text is at most 30 characters anyway.
 */
const PHONE_SHAPE = /^\+?\d+(?:[ -]\d+)*$/;

/** Characters a stored link never holds: white space (the parser drops a tab or a line break without a word), quotes and angle brackets. */
const UNSAFE_LINK_CHARACTER = /[\s"'<>`\\]/;

/**
 * Whether a text is an `https` link to one of the hosts, with no user name, password or port (parsed, never matched by a pattern). The
 * text is stored as typed, so one with a character the parser would drop or rewrite is refused.
 */
function isLinkTo(text: string, hosts: ReadonlySet<string>): boolean {
  if (UNSAFE_LINK_CHARACTER.test(text)) return false;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    hosts.has(url.hostname.toLowerCase())
  );
}

/** The problem of a contact detail already known to be a string, trimmed; `undefined` when it is acceptable. */
function contactProblem(key: ContactKey, text: string): string | undefined {
  // An empty text clears the detail: the shop then shows nothing for it.
  if (text === '') return undefined;
  switch (key) {
    case 'contactTelegram':
      if (text.length > MAX_LINK_LENGTH) return `Use at most ${MAX_LINK_LENGTH} characters.`;
      return isLinkTo(text, TELEGRAM_HOSTS) ? undefined : 'Use a Telegram link such as https://t.me/yourname.';
    case 'contactFacebook':
      if (text.length > MAX_LINK_LENGTH) return `Use at most ${MAX_LINK_LENGTH} characters.`;
      return isLinkTo(text, FACEBOOK_HOSTS) ? undefined : 'Use a Facebook link such as https://facebook.com/yourpage.';
    case 'contactEmail':
      if (text.length > MAX_EMAIL_LENGTH) return `Use at most ${MAX_EMAIL_LENGTH} characters.`;
      return EMAIL.safeParse(text).success ? undefined : 'Enter a valid email address.';
    case 'contactPhone': {
      if (text.length > MAX_PHONE_LENGTH) return `Use at most ${MAX_PHONE_LENGTH} characters.`;
      const digits = text.replace(/\D/g, '').length;
      return PHONE_SHAPE.test(text) && digits >= 6 && digits <= 20
        ? undefined
        : 'Use 6 to 20 digits, with an optional + at the start and single spaces or hyphens between them.';
    }
  }
}

/** The problem of a hidden service types value; `undefined` when it is acceptable. */
function hiddenTypesProblem(value: unknown): string | undefined {
  if (!Array.isArray(value)) return 'Send a list of service types.';
  if (!value.every((item) => typeof item === 'string' && (SERVICE_TYPES as readonly string[]).includes(item))) {
    return `Use only these service types: ${SERVICE_TYPES.join(', ')}.`;
  }
  if (new Set(value).size !== value.length) return 'Name each service type once.';
  if (value.length >= SERVICE_TYPES.length) return 'Keep at least one service type on show.';
  return undefined;
}

/**
 * Judges the value of a storefront setting.
 *
 * Why: ANSWERS settings Q1 and the endpoint doc of `PATCH /admin/storefront/settings`: the four switches must be JSON booleans,
 * `refundHoursBeforeDispatch` an integer from 0 to 72. Decision 088 adds the shop settings: `helpCenter` a JSON boolean;
 * `hiddenServiceTypes` a list of distinct service types that leaves at least one on show; each contact detail a text, trimmed, that `''`
 * clears or else holds an `https` Telegram or Facebook link (at most 200 characters, one of the known hosts), one email address (at most
 * 254) or a phone number (6 to 20 digits, at most 30 characters). Any other key is not a storefront setting.
 *
 * @param key the key as sent
 * @param value the value as sent
 * @returns the sentence for the field, or `undefined` when the value is acceptable
 */
export function policyProblem(key: string, value: unknown): string | undefined {
  if (!isStorefrontSettingKey(key)) return 'This is not a storefront setting.';
  if (key === 'helpCenter' || (BOOLEAN_POLICIES as readonly string[]).includes(key)) {
    return typeof value === 'boolean' ? undefined : 'Use true or false.';
  }
  if (key === 'hiddenServiceTypes') return hiddenTypesProblem(value);
  if ((CONTACT_KEYS as readonly string[]).includes(key)) {
    return typeof value === 'string'
      ? contactProblem(key as ContactKey, value.trim())
      : 'Use text, or an empty text to clear it.';
  }
  // The one number policy is `refundHoursBeforeDispatch`.
  return integerProblem(value, 0, 72);
}

/**
 * The value to store for an accepted setting: a contact detail trimmed, the hidden service types in the order of `SERVICE_TYPES`, any
 * other value as sent.
 *
 * Why: decision 088: strings are stored trimmed, and one order for the hidden types makes the same choice one stored value (so a save of
 * the same types in another order changes nothing and the shop's cached answers stay keyed by one list).
 *
 * @param key the key, already accepted by {@link policyProblem}
 * @param value the value, already accepted by {@link policyProblem}
 * @returns the value to write to the settings row
 */
export function storedSettingValue(key: StorefrontSettingKey, value: unknown): StorefrontSettingValue {
  if (key === 'hiddenServiceTypes') return SERVICE_TYPES.filter((type) => (value as unknown[]).includes(type));
  if ((CONTACT_KEYS as readonly string[]).includes(key)) return (value as string).trim();
  return value as boolean | number;
}

/**
 * Reads a stored setting back for the route's answer: the value when the row holds the key's kind, else `undefined` (the answer then
 * leaves the key out, as for a key never set).
 *
 * Why: the answer holds the keys that have a value (ANSWERS settings Q1); a damaged row must not break it. Hidden service types keep only
 * the known types, in the order of `SERVICE_TYPES`.
 *
 * @param key the key
 * @param value the raw JSON of the settings row, or `undefined` when there is none
 * @returns the value to answer, or `undefined`
 */
export function readSettingValue(key: StorefrontSettingKey, value: unknown): StorefrontSettingValue | undefined {
  if (key === 'hiddenServiceTypes') {
    return Array.isArray(value) ? SERVICE_TYPES.filter((type) => value.includes(type)) : undefined;
  }
  if ((CONTACT_KEYS as readonly string[]).includes(key)) return typeof value === 'string' ? value : undefined;
  if (key === 'helpCenter' || (BOOLEAN_POLICIES as readonly string[]).includes(key)) {
    return typeof value === 'boolean' ? value : undefined;
  }
  return typeof value === 'number' ? value : undefined;
}

/** The contact details the shop footer shows; `null` for one staff left empty. */
export interface ShopContact {
  readonly telegram: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly facebook: string | null;
}

/** The shop settings of decision 088 as the public shop reads them, defaults filled in. */
export interface ShopSettings {
  /** Off answers the public help routes with nothing (`[]`, `404`). */
  readonly helpCenter: boolean;
  /** The service types the shop does not show, in the order of `SERVICE_TYPES`; never every type. */
  readonly hiddenServiceTypes: readonly ServiceType[];
  readonly contact: ShopContact;
}

/** The shop settings when staff set none: the Help Center on, every service type on show, no contact detail. */
export const DEFAULT_SHOP_SETTINGS: ShopSettings = {
  helpCenter: true,
  hiddenServiceTypes: [],
  contact: { telegram: null, email: null, phone: null, facebook: null },
};

/**
 * Reads the shop settings from the settings snapshot, defaults filled in.
 *
 * Why: decision 088: the shop keeps working when a row is missing or damaged, as the policy switches do: `helpCenter` that is not a
 * boolean is on; `hiddenServiceTypes` that is not a list hides nothing, unknown items are dropped, and a list that would hide every type
 * hides none (the route never stores one: "Keep at least one service type on show"); a contact detail that is not a text, or is empty after
 * trimming, is `null`.
 *
 * @param values the settings snapshot (key to JSON value)
 * @returns the shop settings
 */
export function shopSettingsOf(values: Readonly<Record<string, unknown>>): ShopSettings {
  const text = (key: ContactKey): string | null => {
    const value = values[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  };
  const stored = values['hiddenServiceTypes'];
  const hidden = Array.isArray(stored) ? SERVICE_TYPES.filter((type) => stored.includes(type)) : [];
  const helpCenter = values['helpCenter'];
  return {
    helpCenter: typeof helpCenter === 'boolean' ? helpCenter : DEFAULT_SHOP_SETTINGS.helpCenter,
    hiddenServiceTypes: hidden.length >= SERVICE_TYPES.length ? [] : hidden,
    contact: {
      telegram: text('contactTelegram'),
      email: text('contactEmail'),
      phone: text('contactPhone'),
      facebook: text('contactFacebook'),
    },
  };
}
