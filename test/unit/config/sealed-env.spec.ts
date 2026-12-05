// Unit tests of the settings sealed by AWS KMS (decision 095): which values are sealed, what is sent to KMS, and that a process never
// starts on a ciphertext. KMS itself is a fake here; the real key is exercised by the runbook's check after the key is made.
import { describe, expect, it } from 'bun:test';
import { ConfigError, SEALED_REFUSED, parseEnv } from '@src/config';
import {
  type KmsSettings,
  SEALED_PREFIX,
  type SealedValueOpener,
  type SealedValueSealer,
  UnsealError,
  encryptionContextOf,
  regionOfKeyArn,
  sealValue,
  sealedVariables,
  unsealEnvironment,
} from '@src/config/sealed-env';

const ARN = 'arn:aws:kms:eu-central-1:123456789012:key/0a1b2c3d-1111-2222-3333-444455556666';
const KMS = {
  KMS_KEY_ARN: ARN,
  KMS_ACCESS_KEY_ID: 'AKIAEXAMPLEEXAMPLE00',
  KMS_SECRET_ACCESS_KEY: 'example-secret-access-key',
};

/** A fake KMS: a "ciphertext" is the JSON of the context and the plaintext, so a wrong context is refused as KMS refuses it. */
const seal = (variable: string, plain: string): string =>
  SEALED_PREFIX + Buffer.from(JSON.stringify({ context: encryptionContextOf(variable), plain })).toString('base64');

function fakeKms(options: { fail?: Record<string, string> } = {}) {
  const calls: Array<{ context: Record<string, string> }> = [];
  const settings: KmsSettings[] = [];
  const openerFor = (given: KmsSettings): Promise<SealedValueOpener> => {
    settings.push(given);
    return Promise.resolve({
      open(ciphertext, context) {
        calls.push({ context: { ...context } });
        const refusal = options.fail?.[context.variable ?? ''];
        if (refusal !== undefined) return Promise.reject(Object.assign(new Error('refused'), { name: refusal }));
        const body = JSON.parse(Buffer.from(ciphertext).toString('utf8')) as { context: unknown; plain: string };
        if (JSON.stringify(body.context) !== JSON.stringify(context)) {
          return Promise.reject(Object.assign(new Error('refused'), { name: 'InvalidCiphertextException' }));
        }
        return Promise.resolve(Buffer.from(body.plain, 'utf8'));
      },
    });
  };
  return { openerFor, calls, settings };
}

const problemsOf = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (error) {
    if (error instanceof UnsealError) return error.problems;
    throw error;
  }
  return [];
};

describe('sealed settings (decision 095)', () => {
  it('finds the sealed values by their prefix', () => {
    expect(
      sealedVariables({ A: 'plain', B: `${SEALED_PREFIX}AAAA`, C: undefined, D: ` ${SEALED_PREFIX}BBBB ` }),
    ).toEqual(['B', 'D']);
  });

  it('binds a value to its variable through the encryption context', () => {
    expect(encryptionContextOf('TOKEN_PEPPER')).toEqual({ service: 'gsm-backend', variable: 'TOKEN_PEPPER' });
  });

  it('reads the region from the key ARN, and refuses other text', () => {
    expect(regionOfKeyArn(ARN)).toBe('eu-central-1');
    expect(regionOfKeyArn('arn:aws:kms:eu-central-1:123456789012:alias/gsm')).toBeUndefined();
    expect(regionOfKeyArn('0a1b2c3d-1111-2222-3333-444455556666')).toBeUndefined();
  });

  it('does nothing, and asks for no KMS setting, when no value is sealed', async () => {
    const kms = fakeKms();
    const env: Record<string, string | undefined> = { TOKEN_PEPPER: 'plain' };
    expect(await unsealEnvironment(env, kms.openerFor)).toEqual([]);
    expect(env).toEqual({ TOKEN_PEPPER: 'plain' });
    expect(kms.settings).toEqual([]);
  });

  it('opens every sealed value in place, with its own context, and drops the access key afterwards', async () => {
    const kms = fakeKms();
    const env: Record<string, string | undefined> = {
      ...KMS,
      TOKEN_PEPPER: seal('TOKEN_PEPPER', 'the pepper'),
      ENCRYPTION_KEYS: seal('ENCRYPTION_KEYS', 'k1:AAAA,k2:BBBB'),
      MAIL_FROM: 'shop@example.com',
    };
    expect(await unsealEnvironment(env, kms.openerFor)).toEqual(['TOKEN_PEPPER', 'ENCRYPTION_KEYS']);
    expect(env).toEqual({
      KMS_KEY_ARN: ARN,
      TOKEN_PEPPER: 'the pepper',
      ENCRYPTION_KEYS: 'k1:AAAA,k2:BBBB',
      MAIL_FROM: 'shop@example.com',
    });
    expect(kms.settings).toEqual([
      { keyArn: ARN, accessKeyId: KMS.KMS_ACCESS_KEY_ID, secretAccessKey: KMS.KMS_SECRET_ACCESS_KEY },
    ]);
    expect(kms.calls.map((call) => call.context.variable).sort()).toEqual(['ENCRYPTION_KEYS', 'TOKEN_PEPPER']);
  });

  it('refuses a value that was sealed for another variable, and changes nothing', async () => {
    const kms = fakeKms();
    const env: Record<string, string | undefined> = {
      ...KMS,
      TOKEN_PEPPER: seal('CSRF_SECRET', 'moved'),
      CSRF_SECRET: seal('CSRF_SECRET', 'the csrf secret'),
    };
    const before = { ...env };
    expect(await problemsOf(unsealEnvironment(env, kms.openerFor))).toEqual([
      { variable: 'TOKEN_PEPPER', reason: expect.stringContaining('InvalidCiphertextException') },
    ]);
    expect(env).toEqual(before);
  });

  it('names what is missing before it calls KMS', async () => {
    const kms = fakeKms();
    const problems = await problemsOf(unsealEnvironment({ TOKEN_PEPPER: seal('TOKEN_PEPPER', 'x') }, kms.openerFor));
    expect(problems.map((problem) => problem.variable)).toEqual([
      'KMS_KEY_ARN',
      'KMS_ACCESS_KEY_ID',
      'KMS_SECRET_ACCESS_KEY',
    ]);
    expect(kms.settings).toEqual([]);
    expect(
      await problemsOf(unsealEnvironment({ ...KMS, KMS_KEY_ARN: 'alias/gsm', A: seal('A', 'x') }, kms.openerFor)),
    ).toEqual([{ variable: 'KMS_KEY_ARN', reason: expect.stringContaining('is not the ARN of a KMS key') }]);
  });

  it('refuses a malformed value and a sealed KMS setting', async () => {
    const kms = fakeKms();
    expect(
      await problemsOf(unsealEnvironment({ ...KMS, TOKEN_PEPPER: `${SEALED_PREFIX}not base64!` }, kms.openerFor)),
    ).toEqual([{ variable: 'TOKEN_PEPPER', reason: `is not of the form ${SEALED_PREFIX}<base64>` }]);
    const sealedKey = await problemsOf(
      unsealEnvironment({ ...KMS, KMS_SECRET_ACCESS_KEY: seal('KMS_SECRET_ACCESS_KEY', 'x') }, kms.openerFor),
    );
    expect(sealedKey).toEqual([
      { variable: 'KMS_SECRET_ACCESS_KEY', reason: expect.stringContaining('cannot be sealed') },
    ]);
    expect(kms.settings).toEqual([]);
  });

  it('says why KMS refused, by the name of its error, and never prints a value', async () => {
    const kms = fakeKms({
      fail: { A: 'AccessDeniedException', B: 'TimeoutError', C: 'IncorrectKeyException', D: 'ThrottlingException' },
    });
    const env = {
      ...KMS,
      A: seal('A', 'secret-a'),
      B: seal('B', 'secret-b'),
      C: seal('C', 'secret-c'),
      D: seal('D', 'secret-d'),
    };
    let message = '';
    try {
      await unsealEnvironment(env, kms.openerFor);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('A: KMS refused this identity (AccessDeniedException)');
    expect(message).toContain('B: KMS did not answer within 10 s');
    expect(message).toContain('C: it was sealed with another key than KMS_KEY_ARN');
    expect(message).toContain('D: KMS call failed (ThrottlingException)');
    expect(message).not.toContain('secret-');
    expect(message).not.toContain(KMS.KMS_SECRET_ACCESS_KEY);
  });
});

describe('sealValue (decision 095)', () => {
  const seen: Array<{ plain: string; context: Record<string, string> }> = [];
  const sealer: SealedValueSealer = {
    seal(plaintext, context) {
      seen.push({ plain: Buffer.from(plaintext).toString('utf8'), context: { ...context } });
      return Promise.resolve(Buffer.from([1, 2, 3, 250]));
    },
  };

  it('seals the value under the context of its variable and prints the stored form', async () => {
    expect(await sealValue('TOKEN_PEPPER', 'the pepper', sealer)).toBe(`${SEALED_PREFIX}AQID+g==`);
    expect(seen.at(-1)).toEqual({ plain: 'the pepper', context: { service: 'gsm-backend', variable: 'TOKEN_PEPPER' } });
  });

  it('refuses a bad name, a KMS setting, an empty value and one that is too long for KMS', async () => {
    const before = seen.length;
    expect(sealValue('token-pepper', 'x', sealer)).rejects.toThrow('upper case');
    expect(sealValue('KMS_SECRET_ACCESS_KEY', 'x', sealer)).rejects.toThrow('cannot be sealed');
    expect(sealValue('TOKEN_PEPPER', '', sealer)).rejects.toThrow('empty');
    expect(sealValue('TOKEN_PEPPER', 'x'.repeat(4097), sealer)).rejects.toThrow('longer than 4096 bytes');
    await Promise.resolve();
    expect(seen.length).toBe(before);
  });

  it('opens again with the opener of the same key (a round trip through one fake)', async () => {
    const store = new Map<string, { plain: Uint8Array; context: string }>();
    const kms: SealedValueSealer & SealedValueOpener = {
      seal(plaintext, context) {
        const id = `c${store.size}`;
        store.set(id, { plain: plaintext, context: JSON.stringify(context) });
        return Promise.resolve(Buffer.from(id));
      },
      open(ciphertext, context) {
        const entry = store.get(Buffer.from(ciphertext).toString('utf8'));
        if (entry === undefined || entry.context !== JSON.stringify(context)) {
          return Promise.reject(Object.assign(new Error('refused'), { name: 'InvalidCiphertextException' }));
        }
        return Promise.resolve(entry.plain);
      },
    };
    const env: Record<string, string | undefined> = {
      ...KMS,
      CSRF_SECRET: await sealValue('CSRF_SECRET', 'csrf-secret-value', kms),
    };
    expect(await unsealEnvironment(env, () => Promise.resolve(kms))).toEqual(['CSRF_SECRET']);
    expect(env.CSRF_SECRET).toBe('csrf-secret-value');
  });
});

describe('the configuration and a value that is still sealed (decision 095)', () => {
  const issuesOf = (env: Record<string, string>) => {
    try {
      parseEnv(env);
    } catch (error) {
      if (error instanceof ConfigError) return [...error.issues];
      throw error;
    }
    return [];
  };

  it('refuses it in every mode, with one message per variable', () => {
    expect(issuesOf({ NODE_ENV: 'development', TOKEN_PEPPER: seal('TOKEN_PEPPER', 'x') })).toEqual([
      { variable: 'TOKEN_PEPPER', message: SEALED_REFUSED },
    ]);
    expect(
      issuesOf({ NODE_ENV: 'development', DATABASE_URL: seal('DATABASE_URL', 'postgres://u:p@localhost/db') }),
    ).toEqual([{ variable: 'DATABASE_URL', message: SEALED_REFUSED }]);
  });

  it('knows the three KMS settings and shows only whether the key is named', () => {
    const config = parseEnv({ NODE_ENV: 'development', KMS_KEY_ARN: ARN });
    expect(config.kms.keyArn).toBe(ARN);
    expect(issuesOf({ NODE_ENV: 'development', KMS_KEY_ARN: 'alias/gsm' })).toEqual([
      { variable: 'KMS_KEY_ARN', message: 'must be the ARN of a KMS key' },
    ]);
  });
});
