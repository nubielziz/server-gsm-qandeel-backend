// Route contract of the storefront settings (map domain H, stage 16; decision 088): PATCH /admin/storefront/settings. The policies are the
// console's `StorefrontPolicies` (src/features/settings/types/storefront.ts; docs/contract/endpoints/storefront.md); decision 088 adds the
// shop settings (the Help Center switch, the hidden service types, the contact details).
import { z } from 'zod';
import { defineRoute, zJsonObject } from '../../../common/contract';
import { SERVICE_TYPES } from '../../catalog';

/** The settings that have a value: four switches, one number and the six shop settings of decision 088, all optional. */
const Policies = z.object({
  guestCheckout: z.boolean().optional(),
  require3ds: z.boolean().optional(),
  withdrawalWaiver: z.boolean().optional(),
  autoRefundFailed: z.boolean().optional(),
  refundHoursBeforeDispatch: z.number().int().optional(),
  helpCenter: z.boolean().optional().describe('Off: the public help routes answer nothing (decision 088).'),
  hiddenServiceTypes: z
    .array(z.enum(SERVICE_TYPES))
    .optional()
    .describe('The service types the shop does not show, in the order of the type list (decision 088).'),
  contactTelegram: z.string().optional().describe("The shop's Telegram link; `''` when cleared."),
  contactFacebook: z.string().optional().describe("The shop's Facebook page; `''` when cleared."),
  contactEmail: z.string().optional().describe("The shop's contact email; `''` when cleared."),
  contactPhone: z.string().optional().describe("The shop's phone number; `''` when cleared."),
});

/** `PATCH /admin/storefront/settings`. */
export const updateStorefrontSettings = defineRoute({
  key: 'PATCH /admin/storefront/settings',
  summary: 'Change the storefront settings',
  description:
    'A flat partial object of the storefront settings. The five policies: `guestCheckout`, `require3ds`, `withdrawalWaiver` and ' +
    '`autoRefundFailed` must be JSON booleans; `refundHoursBeforeDispatch` a whole number from 0 to 72. The shop settings (decision 088): ' +
    '`helpCenter` a JSON boolean (off: `GET /store/v1/help` answers `[]`, the article and its vote `404`); `hiddenServiceTypes` a list of ' +
    'distinct service types that leaves at least one on show ("Keep at least one service type on show."), stored in the order of the type ' +
    'list (a hidden type is left out of every public catalog and search read; merchants, orders and the console are not affected); ' +
    '`contactTelegram` (an `https` link to `t.me` or `telegram.me`), `contactFacebook` (an `https` link to `facebook.com`, ' +
    '`www.facebook.com`, `m.facebook.com`, `fb.com`, `www.fb.com` or `fb.me`), both at most 200 characters, `contactEmail` (one address, ' +
    'at most 254 characters) and `contactPhone` (an optional `+`, then 6 to 20 digits with single spaces or hyphens between them, at most ' +
    '30 characters) are texts, trimmed, and an empty text clears one. Any other key is `422` on that key ("This is not a storefront ' +
    'setting."); ' +
    'so is a value that does not fit. Every changed key writes an audit row. The answer holds the settings that have a value after the ' +
    'change (the same values `GET /admin/settings` shows). `require3ds` is also the risk rule of that name: one stored value, so a change ' +
    'here shows on `GET /admin/risk/rules`. Sending `require3ds` also needs `risk:*`, the permission of `PUT /admin/risk/rules` ' +
    '(`403 FORBIDDEN`, decision 046).',
  tags: ['settings'],
  surface: 'admin',
  access: 'staff-permission',
  permission: 'settings:storefront',
  body: zJsonObject,
  success: { status: 200, schema: Policies },
  errors: ['UNAUTHORIZED', 'FORBIDDEN', 'CSRF_FAILED', 'VALIDATION_FAILED'],
  examples: {
    request: { guestCheckout: false },
    response: { guestCheckout: false, require3ds: true, refundHoursBeforeDispatch: 24 },
  },
});
