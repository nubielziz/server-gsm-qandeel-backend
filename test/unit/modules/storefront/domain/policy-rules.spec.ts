// Unit tests of the storefront policy rules (feature 16): the five keys, and the value each must carry (ANSWERS settings Q1, the mock's ranges).
// Decision 088: the six shop settings (the Help Center switch, the hidden service types, the contact details), their checks, the stored
// form and how the shop reads them back.
import { describe, expect, it } from 'bun:test';
import { SERVICE_TYPES } from '@src/modules/catalog';
import {
  BOOLEAN_POLICIES,
  CONTACT_KEYS,
  DEFAULT_SHOP_SETTINGS,
  NUMBER_POLICIES,
  POLICY_KEYS,
  POLICY_LABELS,
  SHOP_SETTING_KEYS,
  STOREFRONT_SETTING_KEYS,
  STOREFRONT_SETTING_LABELS,
  isPolicyKey,
  isStorefrontSettingKey,
  policyProblem,
  readSettingValue,
  shopSettingsOf,
  storedSettingValue,
} from '@src/modules/storefront/domain/policy-rules';

describe('the policy keys', () => {
  it('are the four switches and the one number, each with a label for the audit log', () => {
    expect(POLICY_KEYS).toEqual([
      'guestCheckout',
      'require3ds',
      'withdrawalWaiver',
      'autoRefundFailed',
      'refundHoursBeforeDispatch',
    ]);
    expect(BOOLEAN_POLICIES).toHaveLength(4);
    expect(NUMBER_POLICIES).toHaveLength(1);
    for (const key of POLICY_KEYS) expect(POLICY_LABELS[key]).toBeTruthy();
  });

  it('isPolicyKey tells the five from everything else, the retired reminder delay and the two policies of the retired IMEI check included', () => {
    expect(isPolicyKey('guestCheckout')).toBe(true);
    expect(isPolicyKey('abandonedMinutes')).toBe(false);
    expect(isPolicyKey('imeiRetentionDays')).toBe(false);
    expect(isPolicyKey('imeiPrecheck')).toBe(false);
    expect(isPolicyKey('maintenance')).toBe(false);
    expect(isPolicyKey('constructor')).toBe(false);
    expect(isPolicyKey('')).toBe(false);
  });
});

describe('policyProblem', () => {
  it('accepts a boolean for each switch and nothing else', () => {
    for (const key of BOOLEAN_POLICIES) {
      expect(policyProblem(key, true)).toBeUndefined();
      expect(policyProblem(key, false)).toBeUndefined();
      for (const value of ['true', 0, 1, null, undefined, {}, []])
        expect(policyProblem(key, value)).toBe('Use true or false.');
    }
  });

  it('accepts a whole number inside the range of each number, edges included', () => {
    expect(policyProblem('refundHoursBeforeDispatch', 0)).toBeUndefined();
    expect(policyProblem('refundHoursBeforeDispatch', 72)).toBeUndefined();
    expect(policyProblem('refundHoursBeforeDispatch', 73)).toBe('Use a number from 0 to 72.');
    expect(policyProblem('refundHoursBeforeDispatch', -1)).toBe('Use a number from 0 to 72.');
  });

  it('refuses a number that is not a whole JSON number', () => {
    for (const value of [1.5, '24', null, true, Number.NaN, Infinity, []]) {
      expect(policyProblem('refundHoursBeforeDispatch', value)).toBe('Use a whole number.');
    }
  });

  it('refuses a key that is not a storefront setting, the retired reminder delay included', () => {
    expect(policyProblem('maintenance', true)).toBe('This is not a storefront setting.');
    expect(policyProblem('abandonedMinutes', 60)).toBe('This is not a storefront setting.');
    expect(policyProblem('imeiRetentionDays', 30)).toBe('This is not a storefront setting.');
    expect(policyProblem('imeiPrecheck', true)).toBe('This is not a storefront setting.');
    expect(policyProblem('payments.auto_credit_delay_minutes', 5)).toBe('This is not a storefront setting.');
    expect(policyProblem('contact', 'a@b.example')).toBe('This is not a storefront setting.');
    expect(policyProblem('serviceTypes', [])).toBe('This is not a storefront setting.');
  });
});

describe('the shop setting keys (decision 088)', () => {
  it('are six, after the five policies, each with its audit label', () => {
    expect(SHOP_SETTING_KEYS).toEqual([
      'helpCenter',
      'hiddenServiceTypes',
      'contactTelegram',
      'contactFacebook',
      'contactEmail',
      'contactPhone',
    ]);
    expect(STOREFRONT_SETTING_KEYS).toEqual([...POLICY_KEYS, ...SHOP_SETTING_KEYS]);
    expect(STOREFRONT_SETTING_LABELS).toMatchObject({
      helpCenter: 'Help Center',
      hiddenServiceTypes: 'Hidden service types',
      contactTelegram: 'Contact: Telegram',
      contactFacebook: 'Contact: Facebook',
      contactEmail: 'Contact: email',
      contactPhone: 'Contact: phone',
    });
    for (const key of POLICY_KEYS) expect(STOREFRONT_SETTING_LABELS[key]).toBe(POLICY_LABELS[key]);
  });

  it('isStorefrontSettingKey knows the eleven keys and nothing else; isPolicyKey still knows only the five', () => {
    for (const key of STOREFRONT_SETTING_KEYS) expect(isStorefrontSettingKey(key)).toBe(true);
    for (const key of SHOP_SETTING_KEYS) expect(isPolicyKey(key)).toBe(false);
    expect(isStorefrontSettingKey('maintenance')).toBe(false);
    expect(isStorefrontSettingKey('constructor')).toBe(false);
    expect(isStorefrontSettingKey('')).toBe(false);
  });
});

describe('policyProblem for helpCenter', () => {
  it('accepts a JSON boolean and nothing else', () => {
    expect(policyProblem('helpCenter', true)).toBeUndefined();
    expect(policyProblem('helpCenter', false)).toBeUndefined();
    for (const value of ['true', 0, 1, null, undefined, {}, []])
      expect(policyProblem('helpCenter', value)).toBe('Use true or false.');
  });
});

describe('policyProblem for hiddenServiceTypes', () => {
  const all = [...SERVICE_TYPES];
  const allButLast = SERVICE_TYPES.slice(0, -1);

  it('accepts no type, one type, and every type but one, in any order', () => {
    expect(policyProblem('hiddenServiceTypes', [])).toBeUndefined();
    expect(policyProblem('hiddenServiceTypes', [SERVICE_TYPES[0]])).toBeUndefined();
    expect(policyProblem('hiddenServiceTypes', allButLast)).toBeUndefined();
    expect(policyProblem('hiddenServiceTypes', [...allButLast].reverse())).toBeUndefined();
  });

  it('wants a list', () => {
    for (const value of [SERVICE_TYPES[0], null, undefined, {}, true, 1]) {
      expect(policyProblem('hiddenServiceTypes', value)).toBe('Send a list of service types.');
    }
  });

  it('refuses an item that is not a service type, naming the types', () => {
    const message = `Use only these service types: ${SERVICE_TYPES.join(', ')}.`;
    for (const value of [['sms'], [SERVICE_TYPES[0], 'sms'], [1], [null], [SERVICE_TYPES[0].toUpperCase()]]) {
      expect(policyProblem('hiddenServiceTypes', value)).toBe(message);
    }
  });

  it('refuses a type named twice', () => {
    expect(policyProblem('hiddenServiceTypes', [SERVICE_TYPES[0], SERVICE_TYPES[0]])).toBe(
      'Name each service type once.',
    );
  });

  it('keeps at least one service type on show', () => {
    expect(policyProblem('hiddenServiceTypes', all)).toBe('Keep at least one service type on show.');
    expect(policyProblem('hiddenServiceTypes', [...all].reverse())).toBe('Keep at least one service type on show.');
  });
});

describe('policyProblem for the contact details', () => {
  it('wants a text for each, and an empty or blank text clears it', () => {
    for (const key of CONTACT_KEYS) {
      expect(policyProblem(key, '')).toBeUndefined();
      expect(policyProblem(key, '   ')).toBeUndefined();
      for (const value of [null, undefined, 1, true, {}, []]) {
        expect(policyProblem(key, value)).toBe('Use text, or an empty text to clear it.');
      }
    }
  });

  it('takes an https Telegram link to t.me or telegram.me, trimmed, up to 200 characters', () => {
    for (const value of [
      'https://t.me/example_shop',
      '  https://telegram.me/example_shop ',
      'https://T.ME/example_shop',
    ]) {
      expect(policyProblem('contactTelegram', value)).toBeUndefined();
    }
    const bad = 'Use a Telegram link such as https://t.me/yourname.';
    for (const value of [
      'http://t.me/example_shop',
      't.me/example_shop',
      '@example_shop',
      'https://evil.example/t.me',
      'https://t.me.evil.example/x',
      'https://user@t.me/x',
      'https://t.me:8443/x',
      'javascript:alert(1)',
      'https://facebook.com/example',
      // The parser would drop the line break and rewrite the quote: the text is stored as typed, so both are refused.
      'https://t.me/exam\nple',
      'https://t.me/a b',
      'https://t.me/a"b',
      'https://t.me/<b>',
    ]) {
      expect(policyProblem('contactTelegram', value), value).toBe(bad);
    }
    const long = `https://t.me/${'a'.repeat(200 - 'https://t.me/'.length)}`;
    expect(policyProblem('contactTelegram', long)).toBeUndefined();
    expect(policyProblem('contactTelegram', `${long}a`)).toBe('Use at most 200 characters.');
  });

  it('takes an https Facebook link to one of the Facebook hosts, up to 200 characters', () => {
    for (const host of ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.com', 'www.fb.com', 'fb.me']) {
      expect(policyProblem('contactFacebook', `https://${host}/example`), host).toBeUndefined();
    }
    const bad = 'Use a Facebook link such as https://facebook.com/yourpage.';
    for (const value of [
      'http://facebook.com/example',
      'facebook.com/example',
      'https://facebook.com.evil.example/x',
      'https://evilfacebook.com/x',
      'https://l.facebook.com/x',
      'https://t.me/example_shop',
      'not a link',
    ]) {
      expect(policyProblem('contactFacebook', value), value).toBe(bad);
    }
    expect(policyProblem('contactFacebook', `https://facebook.com/${'a'.repeat(200)}`)).toBe(
      'Use at most 200 characters.',
    );
  });

  it('takes one email address, up to 254 characters', () => {
    expect(policyProblem('contactEmail', 'support@shop.example')).toBeUndefined();
    expect(policyProblem('contactEmail', ' support@shop.example ')).toBeUndefined();
    for (const value of ['support', 'support@', '@shop.example', 'a@b.example, c@d.example', 'a b@shop.example']) {
      expect(policyProblem('contactEmail', value), value).toBe('Enter a valid email address.');
    }
    expect(policyProblem('contactEmail', `${'a'.repeat(64)}@${'b'.repeat(190)}.example`)).toBe(
      'Use at most 254 characters.',
    );
  });

  it('takes a phone number: an optional +, 6 to 20 digits, single spaces or hyphens between them, up to 30 characters', () => {
    for (const value of ['+44 20 7946 0000', '+962-79-123-4567', '0791234567', '123456', '12345678901234567890']) {
      expect(policyProblem('contactPhone', value), value).toBeUndefined();
    }
    const bad = 'Use 6 to 20 digits, with an optional + at the start and single spaces or hyphens between them.';
    for (const value of [
      '12345',
      '123456789012345678901',
      '+',
      '++44 20 7946 0000',
      '44+20',
      '+44  20 7946',
      '+44 - 20 7946',
      '-44 20 7946',
      '+44 20 7946-',
      '+ 44 20 7946',
      '(020) 7946 0000',
      '+44 20 7946 0000 ext 2',
      // Only ASCII digits count: a full-width digit is no digit of the check.
      '０７９１２３４５６７',
    ]) {
      expect(policyProblem('contactPhone', value), value).toBe(bad);
    }
    expect(policyProblem('contactPhone', '1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6')).toBe('Use at most 30 characters.');
  });
});

describe('storedSettingValue', () => {
  it('trims a contact detail and stores the hidden types in the order of the type list', () => {
    expect(storedSettingValue('contactEmail', '  support@shop.example ')).toBe('support@shop.example');
    expect(storedSettingValue('contactPhone', '   ')).toBe('');
    const reversed = [...SERVICE_TYPES.slice(0, -1)].reverse();
    expect(storedSettingValue('hiddenServiceTypes', reversed)).toEqual(SERVICE_TYPES.slice(0, -1));
    expect(storedSettingValue('hiddenServiceTypes', [])).toEqual([]);
  });

  it('stores a switch and a number as sent', () => {
    expect(storedSettingValue('helpCenter', false)).toBe(false);
    expect(storedSettingValue('guestCheckout', true)).toBe(true);
    expect(storedSettingValue('refundHoursBeforeDispatch', 24)).toBe(24);
  });
});

describe('readSettingValue', () => {
  it('answers a stored value of the key kind and leaves out anything else', () => {
    expect(readSettingValue('helpCenter', false)).toBe(false);
    expect(readSettingValue('helpCenter', 'off')).toBeUndefined();
    expect(readSettingValue('guestCheckout', true)).toBe(true);
    expect(readSettingValue('refundHoursBeforeDispatch', 24)).toBe(24);
    expect(readSettingValue('refundHoursBeforeDispatch', '24')).toBeUndefined();
    expect(readSettingValue('contactPhone', '')).toBe('');
    expect(readSettingValue('contactPhone', 5)).toBeUndefined();
    expect(readSettingValue('hiddenServiceTypes', 'imei')).toBeUndefined();
    expect(readSettingValue('hiddenServiceTypes', ['sms', SERVICE_TYPES[1], SERVICE_TYPES[0]])).toEqual([
      SERVICE_TYPES[0],
      SERVICE_TYPES[1],
    ]);
    expect(readSettingValue('contactEmail', undefined)).toBeUndefined();
  });
});

describe('shopSettingsOf', () => {
  it('fills in the defaults when nothing is set: the Help Center on, every type on show, no contact detail', () => {
    expect(shopSettingsOf({})).toEqual(DEFAULT_SHOP_SETTINGS);
    expect(DEFAULT_SHOP_SETTINGS).toEqual({
      helpCenter: true,
      hiddenServiceTypes: [],
      contact: { telegram: null, email: null, phone: null, facebook: null },
    });
  });

  it('reads the stored values, an empty contact detail as null', () => {
    expect(
      shopSettingsOf({
        helpCenter: false,
        hiddenServiceTypes: [SERVICE_TYPES[1]],
        contactTelegram: 'https://t.me/example_shop',
        contactFacebook: '',
        contactEmail: 'support@shop.example',
        contactPhone: '+44 20 7946 0000',
      }),
    ).toEqual({
      helpCenter: false,
      hiddenServiceTypes: [SERVICE_TYPES[1]],
      contact: {
        telegram: 'https://t.me/example_shop',
        email: 'support@shop.example',
        phone: '+44 20 7946 0000',
        facebook: null,
      },
    });
  });

  it('reads a damaged row as the default, so the shop keeps working', () => {
    const damaged = shopSettingsOf({
      helpCenter: 'no',
      hiddenServiceTypes: SERVICE_TYPES[0],
      contactTelegram: 42,
      contactFacebook: { url: 'x' },
      contactEmail: null,
      contactPhone: '   ',
    });
    expect(damaged).toEqual(DEFAULT_SHOP_SETTINGS);
    // Unknown items are dropped, the order is the type list's, and a list that would hide every type hides none.
    expect(
      shopSettingsOf({ hiddenServiceTypes: ['sms', SERVICE_TYPES[1], 7, SERVICE_TYPES[0]] }).hiddenServiceTypes,
    ).toEqual([SERVICE_TYPES[0], SERVICE_TYPES[1]]);
    expect(shopSettingsOf({ hiddenServiceTypes: [...SERVICE_TYPES] }).hiddenServiceTypes).toEqual([]);
  });
});
