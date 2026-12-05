// Unit tests of the TLS options of a database connection (decision 094): the authority's file, the end date, and how the options reach
// the driver. The server side (a connection without TLS is refused) is checked against a real server in the decision's rehearsal.
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from '@src/config';
import { Logger } from '@nestjs/common';
import { createPool } from '@src/infra/db/database';
import { DbModule } from '@src/infra/db/db.module';
import { DbService } from '@src/infra/db/db.service';
import type { HealthRegistry } from '@src/infra/health';
import { DATABASE_TLS_WARN_DAYS, databaseTlsFor, databaseTlsWarning, readDatabaseTls } from '@src/infra/db/tls';

// A throwaway authority made for this file with `openssl req -x509` (its key was deleted at once); it ends on 2036-12-02.
const AUTHORITY = `-----BEGIN CERTIFICATE-----
MIIBrDCCAVKgAwIBAgIUB5vQ1r69axUaGk0ub23VZYkjQ6gwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXdGVzdCBkYXRhYmFzZSBhdXRob3JpdHkwHhcNMjYxMjA1MTQw
MDIwWhcNMzYxMjAyMTQwMDIwWjAiMSAwHgYDVQQDDBd0ZXN0IGRhdGFiYXNlIGF1
dGhvcml0eTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABIZFpqsBLQfLFTglWZMM
wGn8MCiR7ljWkz108zO+F8AkmhlaHcWO12cZQKH9yFFCiX5gM15VqddWFG3x3f+y
deKjZjBkMB0GA1UdDgQWBBS7vjyhH7rgm9G0EbvBZ5pHF2IqKjAfBgNVHSMEGDAW
gBS7vjyhH7rgm9G0EbvBZ5pHF2IqKjASBgNVHRMBAf8ECDAGAQH/AgEAMA4GA1Ud
DwEB/wQEAwICBDAKBggqhkjOPQQDAgNIADBFAiB5sP6Ok0onKVhF39g4iY/kjWd2
RwoCsA2+N6Nio9/YPQIhAKSkRLYFROYD6WiTGduFgNegRNt1g9VvQy253gO3q6O1
-----END CERTIFICATE-----
`;
const END = new Date(new X509Certificate(AUTHORITY).validTo);
const DAY_MS = 86_400_000;

const folder = mkdtempSync(join(tmpdir(), 'gsm-db-tls-'));
const caFile = join(folder, 'ca.crt');
writeFileSync(caFile, AUTHORITY);
const notACertificate = join(folder, 'notes.txt');
writeFileSync(notACertificate, 'not a certificate\n');
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('readDatabaseTls (decision 094)', () => {
  it('means no TLS without a path', () => {
    expect(readDatabaseTls(undefined)).toBeUndefined();
  });

  it('trusts the authority in the file and nothing else, and always checks the certificate', () => {
    expect(readDatabaseTls(caFile)).toEqual({ ca: AUTHORITY, rejectUnauthorized: true });
  });

  it('refuses a file that is missing, naming the variable and the path', () => {
    const missing = join(folder, 'missing.crt');
    expect(() => readDatabaseTls(missing)).toThrow(`DATABASE_CA_FILE: cannot read ${missing} (ENOENT)`);
  });

  it('refuses a file that holds no certificate', () => {
    expect(() => readDatabaseTls(notACertificate)).toThrow(
      `DATABASE_CA_FILE: ${notACertificate} does not hold a certificate in PEM form`,
    );
  });
});

describe('databaseTlsFor (decision 094)', () => {
  it('reads the file DATABASE_CA_FILE names', () => {
    const config = parseEnv({ NODE_ENV: 'development', DATABASE_CA_FILE: caFile });
    expect(config.database.caFile).toBe(caFile);
    expect(databaseTlsFor(config)).toEqual({ ca: AUTHORITY, rejectUnauthorized: true });
  });

  it('is nothing when the variable is not set, and under NODE_ENV=test whatever is set (the test database has no TLS)', () => {
    expect(databaseTlsFor(parseEnv({ NODE_ENV: 'development' }))).toBeUndefined();
    // A path that does not exist: under test the file is never opened.
    const config = parseEnv({ NODE_ENV: 'test', DATABASE_CA_FILE: join(folder, 'missing.crt') });
    expect(config.database.caFile).toBeUndefined();
    expect(databaseTlsFor(config)).toBeUndefined();
  });
});

describe('databaseTlsWarning (decision 094)', () => {
  const tls = { ca: AUTHORITY, rejectUnauthorized: true } as const;
  const day = END.toISOString().slice(0, 10);

  it('says nothing while the end is 60 days away or more', () => {
    expect(DATABASE_TLS_WARN_DAYS).toBe(60);
    expect(databaseTlsWarning(tls, new Date('2026-12-05T00:00:00Z'))).toBeUndefined();
    expect(databaseTlsWarning(tls, new Date(END.getTime() - 60 * DAY_MS))).toBeUndefined();
  });

  it('warns from the 60th day before the end, with the date, the days left and the fix', () => {
    const warning = databaseTlsWarning(tls, new Date(END.getTime() - 60 * DAY_MS + 1000));
    expect(warning).toContain(`ends on ${day}, in 59 day(s)`);
    expect(warning).toContain('DATABASE_CA_FILE');
    expect(warning).toContain('deploy/postgres/make-tls.sh --renew');
    expect(databaseTlsWarning(tls, new Date(END.getTime() - 1000))).toContain(`ends on ${day}, in 0 day(s)`);
  });

  it('says that connections are refused once the certificate has ended', () => {
    const warning = databaseTlsWarning(tls, new Date(END.getTime() + 1000));
    expect(warning).toContain(`ended on ${day}`);
    expect(warning).toContain('connections to the database are refused');
  });
});

describe('the boot warning of the database module (decision 094)', () => {
  const registry = { register: () => undefined } as unknown as HealthRegistry;
  const clockAt = (time: number) => ({ now: () => new Date(time), nowMs: () => time });

  it('logs once when the certificate ends within 60 days, and nothing before that or without TLS', async () => {
    const warn = spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const encrypted = new DbService(parseEnv({ NODE_ENV: 'development', DATABASE_CA_FILE: caFile }));
    const plain = new DbService(parseEnv({ NODE_ENV: 'development' }));
    try {
      expect(encrypted.tls).toEqual({ ca: AUTHORITY, rejectUnauthorized: true });
      expect(plain.tls).toBeUndefined();

      new DbModule(encrypted, registry, clockAt(END.getTime() - 400 * DAY_MS)).onModuleInit();
      new DbModule(plain, registry, clockAt(END.getTime() - DAY_MS)).onModuleInit();
      expect(warn).not.toHaveBeenCalled();

      new DbModule(encrypted, registry, clockAt(END.getTime() - 10 * DAY_MS - 1000)).onModuleInit();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('in 10 day(s)');
    } finally {
      warn.mockRestore();
      await encrypted.onApplicationShutdown();
      await plain.onApplicationShutdown();
    }
  });
});

describe('createPool with TLS (decision 094)', () => {
  it('hands the options to the driver, and none without them', async () => {
    const tls = readDatabaseTls(caFile);
    const encrypted = createPool('postgres://u:p@postgres:5432/gsm', 1, undefined, tls);
    const plain = createPool('postgres://u:p@postgres:5432/gsm', 1);
    try {
      expect((encrypted.options as { ssl?: unknown }).ssl).toEqual({ ca: AUTHORITY, rejectUnauthorized: true });
      expect((plain.options as { ssl?: unknown }).ssl).toBeUndefined();
    } finally {
      await encrypted.end();
      await plain.end();
    }
  });
});
