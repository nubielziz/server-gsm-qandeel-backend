// The script that makes the database server's certificate (decision 094): what it writes, and what it refuses. It runs the real
// script with openssl in a folder of the test; nothing is started.
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../../deploy/postgres/make-tls.sh', import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), 'gsm-pg-tls-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Runs a command and returns its exit code and output. */
async function run(command: string[], env: Record<string, string> = {}) {
  // An empty PG_TLS_OWNER leaves the key's owner alone: the test is not root.
  const child = Bun.spawn(command, {
    env: { ...process.env, PG_TLS_OWNER: '', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}
const makeTls = (args: string[], env: Record<string, string> = {}) => run(['bash', SCRIPT, ...args], env);
const textOf = async (file: string) => (await run(['openssl', 'x509', '-in', file, '-noout', '-text'])).stdout;
const fingerprintOf = async (file: string) =>
  (await run(['openssl', 'x509', '-in', file, '-noout', '-fingerprint', '-sha256'])).stdout.trim();
const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);

describe('deploy/postgres/make-tls.sh', () => {
  const dir = join(work, 'first');

  it('writes the authority, the certificate and the key, and keeps nothing that could sign again', async () => {
    const made = await makeTls([dir]);
    expect(made.stderr).toBe('');
    expect(made.code).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(['ca.crt', 'server.crt', 'server.key']);
    // PostgreSQL refuses a key that its group or anyone else can read.
    expect(mode(join(dir, 'server.key'))).toBe('600');
    expect(mode(join(dir, 'ca.crt'))).toBe('644');
    expect(mode(join(dir, 'server.crt'))).toBe('644');
  });

  it('signs a server certificate for the name the containers connect to, under an authority that can only sign', async () => {
    const verified = await run(['openssl', 'verify', '-CAfile', join(dir, 'ca.crt'), join(dir, 'server.crt')]);
    expect(verified.code).toBe(0);
    const server = await textOf(join(dir, 'server.crt'));
    expect(server).toContain('DNS:postgres');
    expect(server).toContain('CA:FALSE');
    expect(server).toContain('TLS Web Server Authentication');
    const authority = await textOf(join(dir, 'ca.crt'));
    expect(authority).toContain('CA:TRUE');
    expect(authority).toContain('Certificate Sign');
    expect(authority).not.toContain('DNS:');
  });

  it('refuses to replace a certificate unless it is told to renew', async () => {
    const before = await fingerprintOf(join(dir, 'server.crt'));
    const again = await makeTls([dir]);
    expect(again.code).toBe(73);
    expect(again.stderr).toContain('--renew');
    expect(await fingerprintOf(join(dir, 'server.crt'))).toBe(before);

    const renewed = await makeTls(['--renew', dir]);
    expect(renewed.code).toBe(0);
    expect(await fingerprintOf(join(dir, 'server.crt'))).not.toBe(before);
    // The renewed pair belongs together: the old authority no longer answers for the new certificate.
    expect((await run(['openssl', 'verify', '-CAfile', join(dir, 'ca.crt'), join(dir, 'server.crt')])).code).toBe(0);
  });

  it('takes another host name, and refuses one that is not a host name before it writes anything', async () => {
    const named = join(work, 'named');
    expect((await makeTls([named], { PG_TLS_NAME: 'db.internal' })).code).toBe(0);
    expect(await textOf(join(named, 'server.crt'))).toContain('DNS:db.internal');

    const refused = join(work, 'refused');
    const bad = await makeTls([refused], { PG_TLS_NAME: 'postgres; rm -rf /' });
    expect(bad.code).toBe(64);
    expect(() => statSync(refused)).toThrow();
    expect((await makeTls([join(work, 'days')], { PG_TLS_DAYS: 'ten' })).code).toBe(64);
    expect((await makeTls([join(work, 'a'), join(work, 'b')])).code).toBe(64);
  });
});
