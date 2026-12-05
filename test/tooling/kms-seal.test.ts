// Tests of the seal tool (decision 095): what it prints and what it refuses, with a fake KMS.
import { describe, expect, it } from 'bun:test';
import { runSealCommand } from '../../scripts/kms-seal';
import { SEALED_PREFIX, UnsealError } from '@src/config';

const KMS = {
  KMS_KEY_ARN: 'arn:aws:kms:eu-central-1:123456789012:key/0a1b2c3d-1111-2222-3333-444455556666',
  KMS_ACCESS_KEY_ID: 'AKIAEXAMPLEEXAMPLE00',
  KMS_SECRET_ACCESS_KEY: 'example-secret-access-key',
};

function run(argv: string[], env: Record<string, string | undefined>, input = '', fail?: Error) {
  const out: string[] = [];
  const err: string[] = [];
  const sealed: string[] = [];
  const code = runSealCommand(argv, {
    env,
    readInput: () => Promise.resolve(input),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sealerFor: () =>
      Promise.resolve({
        seal(plaintext) {
          if (fail) return Promise.reject(fail);
          sealed.push(Buffer.from(plaintext).toString('utf8'));
          return Promise.resolve(Buffer.from('ciphertext'));
        },
      }),
    unseal: (given) =>
      fail
        ? Promise.reject(fail)
        : Promise.resolve(Object.keys(given).filter((name) => given[name]?.startsWith(SEALED_PREFIX))),
  });
  return code.then((exit) => ({ exit, out, err, sealed }));
}

describe('bun scripts/kms-seal.ts', () => {
  it('seals the secret of standard input without its trailing line break and prints only the sealed form', async () => {
    const result = await run(['seal', 'TOKEN_PEPPER'], KMS, 'the pepper\n');
    expect(result).toEqual({
      exit: 0,
      out: [`${SEALED_PREFIX}${Buffer.from('ciphertext').toString('base64')}`],
      err: [],
      sealed: ['the pepper'],
    });
  });

  it('refuses wrong use with exit code 64: no command, an unknown variable, a missing KMS setting, an empty secret', async () => {
    expect((await run([], KMS)).exit).toBe(64);
    expect((await run(['seal'], KMS)).exit).toBe(64);
    expect((await run(['seal', 'TOKEN_PEPPER', 'extra'], KMS)).exit).toBe(64);
    expect(await run(['seal', 'NOT_A_SETTING'], KMS, 'x')).toMatchObject({ exit: 64, sealed: [] });
    expect(await run(['seal', 'TOKEN_PEPPER'], { ...KMS, KMS_SECRET_ACCESS_KEY: '' }, 'x')).toMatchObject({
      exit: 64,
      err: ['KMS_SECRET_ACCESS_KEY is required.'],
    });
    expect(await run(['seal', 'TOKEN_PEPPER'], KMS, '\n')).toMatchObject({
      exit: 64,
      err: ['The value is empty'],
      sealed: [],
    });
    expect(await run(['seal', 'KMS_SECRET_ACCESS_KEY'], KMS, 'x')).toMatchObject({ exit: 64, sealed: [] });
  });

  it('says only the name of a KMS error', async () => {
    const refused = Object.assign(new Error('User arn:aws:iam::123456789012:user/x is not authorized'), {
      name: 'AccessDeniedException',
    });
    expect(await run(['seal', 'TOKEN_PEPPER'], KMS, 'x', refused)).toMatchObject({
      exit: 1,
      out: [],
      err: ['Sealing failed (AccessDeniedException).'],
    });
  });

  it('check: names the sealed settings it could open, says so when none is sealed, and fails with the problem list', async () => {
    expect(await run(['check'], { TOKEN_PEPPER: 'plain' })).toMatchObject({
      exit: 0,
      out: ['No setting of this environment is sealed.'],
    });
    const env = {
      ...KMS,
      TOKEN_PEPPER: `${SEALED_PREFIX}AAAA`,
      CSRF_SECRET: `${SEALED_PREFIX}BBBB`,
      MAIL_FROM: 'a@b.example',
    };
    expect(await run(['check'], env)).toMatchObject({
      exit: 0,
      out: ['Opened 2 sealed setting(s): TOKEN_PEPPER, CSRF_SECRET'],
    });
    const failed = await run(
      ['check'],
      env,
      '',
      new UnsealError([{ variable: 'TOKEN_PEPPER', reason: 'KMS refused' }]),
    );
    expect(failed.exit).toBe(1);
    expect(failed.err.join('\n')).toContain('TOKEN_PEPPER: KMS refused');
    // The check works on a copy: the environment it was given is unchanged.
    expect(env.TOKEN_PEPPER).toBe(`${SEALED_PREFIX}AAAA`);
  });
});
