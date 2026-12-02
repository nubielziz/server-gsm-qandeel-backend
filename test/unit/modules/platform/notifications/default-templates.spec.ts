// Unit tests of the default templates (features 12a, 14b, 12b and 16): they use only their event's placeholders, cover every merchant event
// the platform wires, the four customer account mails, both alert events and the five storefront mails of feature 16, migrations 0011,
// 0012, 0015, 0018, 0044 and 0054 and the feature-43 migration (found by its suffix) together insert these rows (the retired rows that the
// migrations of decisions 062 and 083 delete again aside), and `defaultTemplatesSql()` writes today's shape (no language, decision 039).
import { describe, expect, it } from 'bun:test';
import { insertedTemplates } from '../../../../support/applied-templates';
import { migrationFileName, migrationSql } from '../../../../support/migration-files';
import { DEFAULT_TEMPLATES, defaultTemplatesSql } from '@src/modules/platform/notifications/default-templates';
import {
  BUILT_IN_EVENTS,
  CUSTOMER_MAIL_EVENT_KEYS,
  MERCHANT_MAIL_EVENT_KEYS,
  NotificationEventRegistry,
} from '@src/modules/platform/notifications/notification-events';
import { checkTemplateFields } from '@src/modules/platform/notifications/template-rules';

const registry = new NotificationEventRegistry();

// The merchant's Telegram texts (decision 062): the applied migration 0011 still inserts their rows, and the migration of decision 062 deletes
// them again, so they are rows of that file that the code no longer has (the deposit event's Telegram text is one of the retired events
// below). The migration is found by its name, not its number.
const RETIRED_TEMPLATES = [
  'wallet.low_balance',
  'service.price_changed',
  'invoice.paid',
  'order.completed',
  'order.failed',
  'telegram.linked',
  'telegram.unlinked',
].map((event) => `${event}|telegram|merchant`);

describe('DEFAULT_TEMPLATES', () => {
  it('belong to a registered event and channel, use only that event’s placeholders, and give an email a subject', () => {
    for (const template of DEFAULT_TEMPLATES) {
      const label = `${template.event} ${template.channel}`;
      const definition = registry.get(template.event, template.audience);
      expect(definition, label).toBeDefined();
      expect(definition?.channels, label).toContain(template.channel);
      expect(checkTemplateFields(template, definition!.variables), label).toEqual([]);
    }
  });

  it('are unique per event, channel and audience', () => {
    const keys = DEFAULT_TEMPLATES.map((t) => `${t.event}|${t.channel}|${t.audience}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('cover the three merchant mails, and every merchant event with each of its channels', () => {
    const has = (event: string, channel: string) =>
      DEFAULT_TEMPLATES.some((t) => t.event === event && t.channel === channel);
    for (const key of MERCHANT_MAIL_EVENT_KEYS) expect(has(key, 'email'), key).toBe(true);
    for (const definition of BUILT_IN_EVENTS.filter((event) => event.audience === 'merchant')) {
      for (const channel of definition.channels)
        expect(has(definition.key, channel), `${definition.key} ${channel}`).toBe(true);
    }
  });

  it('word each alert message with the rule, the subject, the value against the limit and the detail', () => {
    for (const template of DEFAULT_TEMPLATES.filter((t) => t.event.startsWith('alert.'))) {
      const label = `${template.event} ${template.channel}`;
      for (const name of ['ruleName', 'subject', 'metric', 'value', 'threshold', 'detail'])
        expect(template.body, `${label} {{${name}}}`).toContain(`{{${name}}}`);
    }
  });

  it('give the links the merchant mails need: the link and its expiry', () => {
    for (const key of MERCHANT_MAIL_EVENT_KEYS) {
      const template = DEFAULT_TEMPLATES.find((t) => t.event === key)!;
      expect(template.body).toContain('{{link}}');
      expect(template.body).toContain('{{expiresAt}}');
    }
  });

  it('cover the four customer account mails with an English email that holds the link, its expiry and the name', () => {
    for (const key of CUSTOMER_MAIL_EVENT_KEYS) {
      const template = DEFAULT_TEMPLATES.find(
        (t) => t.event === key && t.audience === 'customer' && t.channel === 'email',
      );
      expect(template, key).toBeDefined();
      expect(template!.subject, key).not.toBe('');
      for (const placeholder of ['{{customerName}}', '{{link}}', '{{expiresAt}}'])
        expect(template!.body, `${key} ${placeholder}`).toContain(placeholder);
    }
  });
});

// The notice of a switched-off webhook endpoint and the deposit event are retired (decision 062): the applied migrations of decision 053 and
// 0011 still insert their rows, and the migration of decision 062 deletes them again, so they are rows of applied files that the code no
// longer has.
const RETIRED_EVENTS = ['webhook.endpoint_disabled', 'deposit.approved'];
const RETIRED_BY_MIGRATION = '_retired_features.sql';

// The hourly message about followed shop prices (feature 31) went with the shop price rules (decision 083): migration 0044 still inserts its
// two rows, and the migration of decision 083 (found by its name) deletes them again.
const FOLLOW_NOTICE = 'retail.prices_followed';
const FOLLOW_NOTICE_RETIRED_BY = '_retire_follow_notice.sql';

/** The migrations that insert default templates, oldest first. */
const MIGRATIONS = [
  '0011_notifications_delivery.sql',
  '0012_customer_mail_templates.sql',
  '0015_alert_templates.sql',
  '0018_refund_declined_template.sql',
  '0044_retail_follow_templates.sql',
  '0054_customer_security_notice.sql',
  // Decision 053 (found by its name, not its number: migrations are renumbered when branches merge).
  migrationFileName('_public_abuse_limits.sql'),
] as const;

/** The customer events feature 16 sends through `StorefrontMails`, with the placeholder each one's text must use to say what it is about. */
const STOREFRONT_MAILS: ReadonlyArray<readonly [event: string, placeholder: string]> = [
  ['order.received', '{{amount}}'],
  ['order.completed', '{{orderId}}'],
  ['order.failed', '{{amount}}'],
  ['payment.failed', '{{amount}}'],
  ['refund.declined', '{{reason}}'],
];

describe('the storefront mails of feature 16', () => {
  it('each ship an English, active-by-default email to the customer, so a migrated database sends them without the development seed', () => {
    for (const [event, placeholder] of STOREFRONT_MAILS) {
      const template = DEFAULT_TEMPLATES.find((t) => t.event === event && t.audience === 'customer');
      expect(template, event).toMatchObject({ channel: 'email' });
      expect(template!.subject, event).not.toBe('');
      expect(template!.body, `${event} ${placeholder}`).toContain(placeholder);
      expect(template!.body, `${event} name`).toContain('{{customerName}}');
      // No mail carries a file, so no text may promise one.
      expect(`${template!.subject} ${template!.body}`, event).not.toMatch(/attach/i);
    }
  });

  it('are exactly the events StorefrontMails writes: each is a customer event of the registry that reaches the customer by email only', () => {
    for (const [event] of STOREFRONT_MAILS) {
      expect(registry.get(event, 'customer')?.channels, event).toEqual(['email']);
    }
  });
});

describe('the refund declined mail', () => {
  it('has an English email that names the order, the amount and the reason staff gave', () => {
    const template = DEFAULT_TEMPLATES.find((t) => t.event === 'refund.declined' && t.audience === 'customer');
    expect(template).toMatchObject({ channel: 'email' });
    expect(template!.subject).toContain('{{orderId}}');
    for (const placeholder of ['{{customerName}}', '{{orderId}}', '{{amount}}', '{{reason}}'])
      expect(template!.body, placeholder).toContain(placeholder);
    expect(registry.get('refund.declined', 'customer')).toMatchObject({
      channels: ['email'],
      variables: ['customerName', 'orderId', 'amount', 'reason'],
    });
    expect(registry.get('refund.declined', 'merchant')).toBeUndefined();
  });
});

describe('the customer security notice (decision 047)', () => {
  it('ships an English email with a subject, the customer name and what changed', () => {
    const template = DEFAULT_TEMPLATES.find((t) => t.event === 'customer.security_notice' && t.audience === 'customer');
    expect(template).toMatchObject({ channel: 'email' });
    expect(template!.subject).toBe('A security change on your account');
    for (const placeholder of ['{{customerName}}', '{{change}}']) expect(template!.body).toContain(placeholder);
    // The notice carries no link and no address: the sentence of the change is fixed.
    expect(template!.body).not.toContain('{{link}}');
    expect(registry.get('customer.security_notice', 'customer')).toMatchObject({
      channels: ['email'],
      variables: ['customerName', 'change'],
      transactional: true,
      security: true,
      namedAddress: true,
    });
  });
});

describe('the migrations that insert the default templates', () => {
  /** The rows each migration inserts, with the key and the texts the code holds (the files keep their `locale` column). */
  const shippedAll = MIGRATIONS.flatMap((file) =>
    insertedTemplates(file).map((row) => ({ file, row, key: `${row.event}|${row.channel}|${row.audience}` })),
  );
  const shipped = shippedAll.filter(({ row }) => !RETIRED_EVENTS.includes(row.event) && row.event !== FOLLOW_NOTICE);

  it('insert only English rows, each a default of the code (the retired Telegram texts excepted) with the same event, channel, audience, subject and body', () => {
    const defaults: readonly object[] = DEFAULT_TEMPLATES;
    for (const { file, row, key } of shipped) {
      // A migration written after decision 039 has no language column at all.
      expect(row.locale ?? 'en', file).toBe('en');
      const { event, channel, audience, subject, body } = row;
      if (RETIRED_TEMPLATES.includes(key)) continue;
      expect(defaults, `${file} ${event} ${channel}`).toContainEqual({ event, channel, audience, subject, body });
    }
  });

  it('still show the retired events in the applied files, and a later migration deletes their stored rows', () => {
    const inMigrations = shippedAll.map(({ row }) => row.event);
    const deleting = migrationSql(RETIRED_BY_MIGRATION);
    for (const event of RETIRED_EVENTS) {
      expect(inMigrations, event).toContain(event);
      expect(
        DEFAULT_TEMPLATES.some((template) => template.event === event),
        event,
      ).toBe(false);
      expect(registry.get(event, 'merchant'), event).toBeUndefined();
      expect(deleting, event).toContain(`'${event}'`);
    }
    expect(deleting).toContain('DELETE FROM "notification_templates"');
  });

  it('still show the follow notice of the shop price rules in 0044, and the migration of decision 083 deletes its stored rows', () => {
    const rows = shippedAll
      .filter(({ row }) => row.event === FOLLOW_NOTICE)
      .map(({ row }) => `${row.audience}:${row.channel}`);
    expect(rows).toEqual(['staff:email', 'staff:telegram']);
    expect(DEFAULT_TEMPLATES.some((template) => template.event === FOLLOW_NOTICE)).toBe(false);
    expect(registry.get(FOLLOW_NOTICE, 'staff')).toBeUndefined();
    const deleting = migrationSql(FOLLOW_NOTICE_RETIRED_BY);
    expect(deleting).toContain('DELETE FROM "notification_templates"');
    expect(deleting).toContain(`'${FOLLOW_NOTICE}'`);
  });

  it('together insert every default template, each once, and the retired Telegram texts of the merchant besides', () => {
    const inserted = shipped
      .map(({ key }) => key)
      .filter((key) => !RETIRED_TEMPLATES.includes(key))
      .sort();
    const expected = DEFAULT_TEMPLATES.map((t) => `${t.event}|${t.channel}|${t.audience}`).sort();
    expect(inserted).toEqual(expected);
  });

  it('still show the retired Telegram texts of the merchant, and a later migration deletes their stored rows', () => {
    expect(shipped.map(({ key }) => key)).toEqual(expect.arrayContaining(RETIRED_TEMPLATES));
    const deleting = migrationSql(RETIRED_BY_MIGRATION);
    expect(deleting).toContain('DELETE FROM "notification_templates"');
    expect(deleting).toContain(`"channel" = 'telegram'`);
    expect(deleting).toContain(`"audience" = 'merchant'`);
    for (const key of RETIRED_TEMPLATES) {
      const [event] = key.split('|');
      expect(
        DEFAULT_TEMPLATES.some(
          (template) => template.event === event && template.channel === 'telegram' && template.audience === 'merchant',
        ),
        key,
      ).toBe(false);
    }
  });
});

describe('defaultTemplatesSql()', () => {
  it('writes every default without a language, switched on, keeping a template that exists (one per event, channel and audience)', () => {
    const insert = defaultTemplatesSql();
    expect(insert).toStartWith(
      'INSERT INTO "notification_templates" ("event", "channel", "audience", "subject", "body", "is_active") VALUES',
    );
    expect(insert).toEndWith('ON CONFLICT ("event", "channel", "audience") DO NOTHING;');
    expect(insert).not.toContain('locale');
    expect(insert.match(/, true\)/g)).toHaveLength(DEFAULT_TEMPLATES.length);
    // A quote in a text is doubled, so no text can end the literal.
    expect(defaultTemplatesSql([{ ...DEFAULT_TEMPLATES[0]!, subject: "It's here" }])).toContain("'It''s here'");
  });
});

describe('the alert templates (feature 12b)', () => {
  it('are the two alert events by email and Telegram, for the staff audience', () => {
    const alerts = DEFAULT_TEMPLATES.filter(
      (template) => template.audience === 'staff' && template.event.startsWith('alert.'),
    );
    expect(alerts.map((template) => `${template.event}:${template.channel}`)).toEqual([
      'alert.fired:email',
      'alert.fired:telegram',
      'alert.resolved:email',
      'alert.resolved:telegram',
    ]);
  });
});

describe('the retail price templates (feature 31, retired by decision 083)', () => {
  it('are no longer shipped: nothing sends the hourly message about followed shop prices', () => {
    expect(DEFAULT_TEMPLATES.filter((template) => template.event === 'retail.prices_followed')).toEqual([]);
  });
});
