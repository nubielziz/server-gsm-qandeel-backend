// Settings sealed by AWS KMS (decision 095). A value of the form `kms:v1:<base64>` in the environment is a ciphertext that only the
// installation's KMS key opens. An entry point opens them once, before the configuration is read (`unsealProcessEnvOrExit`). Without
// such a value nothing here loads the AWS SDK or touches the network, so development and the test suites are not affected.

/** What a sealed value starts with: the scheme and the version of the format. */
export const SEALED_PREFIX = 'kms:v1:';

/** The `service` entry of the encryption context of every sealed value (decision 095). */
export const SEALED_SERVICE = 'gsm-backend';

/** The three settings the opening itself reads; they can never be sealed. */
export const KMS_SETTINGS = ['KMS_KEY_ARN', 'KMS_ACCESS_KEY_ID', 'KMS_SECRET_ACCESS_KEY'] as const;

/** The longest wait for one answer of KMS, in milliseconds. */
const OPEN_TIMEOUT_MS = 10_000;

/** A KMS key ARN, in any partition; the first group is the region. */
const KEY_ARN = /^arn:aws[a-z-]*:kms:([a-z0-9-]+):\d{12}:key\/[0-9a-f-]{36}$/;

/** One variable that could not be opened, and why (never its value). */
export interface UnsealProblem {
  readonly variable: string;
  readonly reason: string;
}

/**
 * Raised when a sealed setting cannot be opened.
 *
 * Why: decision 095: a process must not start on a ciphertext in place of a secret. The message lists every variable with its
 * reason and never a value.
 */
export class UnsealError extends Error {
  constructor(readonly problems: readonly UnsealProblem[]) {
    super(`Sealed settings could not be opened:\n${problems.map((p) => `  - ${p.variable}: ${p.reason}`).join('\n')}`);
    this.name = 'UnsealError';
  }
}

/** Opens ciphertexts with the installation's KMS key. Tests pass a fake. */
export interface SealedValueOpener {
  /**
   * Opens one ciphertext.
   *
   * @param ciphertext the bytes KMS returned when the value was sealed
   * @param context the encryption context the value was sealed with; KMS refuses any other
   * @returns the plaintext bytes
   * @throws {Error} when KMS refuses (its error name tells why) or does not answer in time
   */
  open(ciphertext: Uint8Array, context: Readonly<Record<string, string>>): Promise<Uint8Array>;
}

/** What {@link createKmsOpener} needs: the key and the identity that may use it. */
export interface KmsSettings {
  readonly keyArn: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

/**
 * The names of the variables whose value is sealed.
 *
 * @param env the environment
 * @returns the names, in the environment's order
 */
export function sealedVariables(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env).filter((name) => env[name]?.trim().startsWith(SEALED_PREFIX));
}

/**
 * The encryption context of a sealed variable.
 *
 * Why: decision 095: KMS opens a ciphertext only with the context it was sealed with, so a value sealed for one variable cannot be
 * moved to another, and the key policy can require `service` of every call. The context is not secret (it appears in the audit log).
 *
 * @param variable the variable's name
 * @returns the context to seal and to open with
 */
export function encryptionContextOf(variable: string): Record<string, string> {
  return { service: SEALED_SERVICE, variable };
}

/**
 * Reads the region from a KMS key ARN.
 *
 * @param keyArn `KMS_KEY_ARN`
 * @returns the region, or undefined when the text is not a key ARN
 */
export function regionOfKeyArn(keyArn: string): string | undefined {
  return KEY_ARN.exec(keyArn)?.[1];
}

/**
 * Builds the opener that calls AWS KMS.
 *
 * Why: decision 095: the key never leaves KMS; the process sends a ciphertext and receives the plaintext over TLS. The key's ARN is
 * sent with every call, so a ciphertext made under any other key is refused. The SDK is imported here, on first use only.
 *
 * @param settings the key's ARN and the access key of the identity that may decrypt with it
 * @returns the opener
 * @throws {Error} when the ARN is not a key ARN
 */
export async function createKmsOpener(settings: KmsSettings): Promise<SealedValueOpener> {
  const region = regionOfKeyArn(settings.keyArn);
  if (region === undefined) throw new Error('KMS_KEY_ARN is not the ARN of a KMS key');
  const { DecryptCommand, KMSClient } = await import('@aws-sdk/client-kms');
  const client = new KMSClient({
    region,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    maxAttempts: 3,
  });
  return {
    async open(ciphertext, context) {
      const answer = await client.send(
        new DecryptCommand({ CiphertextBlob: ciphertext, KeyId: settings.keyArn, EncryptionContext: { ...context } }),
        { abortSignal: AbortSignal.timeout(OPEN_TIMEOUT_MS) },
      );
      if (answer.Plaintext === undefined) throw new Error('KMS returned no plaintext');
      return answer.Plaintext;
    },
  };
}

/** The most bytes KMS seals in one call (its `Encrypt` limit). */
export const SEAL_MAX_BYTES = 4096;

/** Seals plaintexts with the installation's KMS key. Tests pass a fake. */
export interface SealedValueSealer {
  /**
   * Seals one plaintext.
   *
   * @param plaintext the bytes to seal, at most {@link SEAL_MAX_BYTES}
   * @param context the encryption context; the same one must be given to open the result
   * @returns the ciphertext bytes
   * @throws {Error} when KMS refuses or does not answer in time
   */
  seal(plaintext: Uint8Array, context: Readonly<Record<string, string>>): Promise<Uint8Array>;
}

/**
 * Builds the sealer that calls AWS KMS.
 *
 * Why: decision 095: sealing is an operator's act, done with an identity that may call `kms:Encrypt`; the server's own identity may
 * only decrypt, so a break-in on the server cannot plant a sealed value of its choosing.
 *
 * @param settings the key's ARN and the access key of an identity that may encrypt with it
 * @returns the sealer
 * @throws {Error} when the ARN is not a key ARN
 */
export async function createKmsSealer(settings: KmsSettings): Promise<SealedValueSealer> {
  const region = regionOfKeyArn(settings.keyArn);
  if (region === undefined) throw new Error('KMS_KEY_ARN is not the ARN of a KMS key');
  const { EncryptCommand, KMSClient } = await import('@aws-sdk/client-kms');
  const client = new KMSClient({
    region,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    maxAttempts: 3,
  });
  return {
    async seal(plaintext, context) {
      const answer = await client.send(
        new EncryptCommand({ Plaintext: plaintext, KeyId: settings.keyArn, EncryptionContext: { ...context } }),
        { abortSignal: AbortSignal.timeout(OPEN_TIMEOUT_MS) },
      );
      if (answer.CiphertextBlob === undefined) throw new Error('KMS returned no ciphertext');
      return answer.CiphertextBlob;
    },
  };
}

/**
 * Seals a setting's value for one variable.
 *
 * Why: decision 095: the result is what `.env.production` carries in place of the secret. It opens only as that variable (the
 * encryption context), only with the installation's key.
 *
 * @param variable the variable the value belongs to
 * @param plain the secret
 * @param sealer the KMS sealer
 * @returns the sealed value, `kms:v1:<base64>`
 * @throws {RangeError} when the name is not a variable name or one of the KMS settings, or the value is empty or too long
 */
export async function sealValue(variable: string, plain: string, sealer: SealedValueSealer): Promise<string> {
  if (!/^[A-Z][A-Z0-9_]*$/.test(variable))
    throw new RangeError('The variable name must be upper case letters, digits and "_"');
  if ((KMS_SETTINGS as readonly string[]).includes(variable)) {
    throw new RangeError(`${variable} cannot be sealed: opening the sealed values needs it`);
  }
  const bytes = Buffer.from(plain, 'utf8');
  if (bytes.length === 0) throw new RangeError('The value is empty');
  if (bytes.length > SEAL_MAX_BYTES)
    throw new RangeError(`The value is longer than ${SEAL_MAX_BYTES} bytes, the most KMS seals`);
  const ciphertext = await sealer.seal(bytes, encryptionContextOf(variable));
  return SEALED_PREFIX + Buffer.from(ciphertext).toString('base64');
}

/** Says why an opening failed, from the error's name (AWS names its refusals); never from a message that could carry data. */
function reasonOf(error: unknown): string {
  const name = error instanceof Error ? error.name : 'Error';
  switch (name) {
    case 'InvalidCiphertextException':
      return 'KMS cannot open it (InvalidCiphertextException): it was sealed for another variable, or the value is damaged';
    case 'IncorrectKeyException':
      return 'it was sealed with another key than KMS_KEY_ARN (IncorrectKeyException)';
    case 'AccessDeniedException':
      return "KMS refused this identity (AccessDeniedException): check the key policy, the identity's policy and the address it allows";
    case 'TimeoutError':
    case 'AbortError':
      return `KMS did not answer within ${OPEN_TIMEOUT_MS / 1000} s`;
    default:
      return `KMS call failed (${name})`;
  }
}

/**
 * Opens every sealed value of an environment in place.
 *
 * Why: decision 095: the secrets of `.env.production` lie on the server's disk as ciphertexts; the plaintext exists only in the
 * memory of the processes. All values are opened in parallel, and either all of them are replaced or none.
 *
 * Side effects: one KMS `Decrypt` call per sealed value (each is recorded in the account's audit log); writes the plaintexts into
 * `env` and removes `KMS_ACCESS_KEY_ID` and `KMS_SECRET_ACCESS_KEY` from it, because nothing after this point needs them.
 *
 * @param env the environment to open, usually `process.env`
 * @param openerFor builds the opener; defaults to {@link createKmsOpener}
 * @returns the names of the variables that were opened (empty when none was sealed)
 * @throws {UnsealError} when a setting is missing, a value is malformed, or KMS refuses or cannot be reached
 */
export async function unsealEnvironment(
  env: Record<string, string | undefined>,
  openerFor: (settings: KmsSettings) => Promise<SealedValueOpener> = createKmsOpener,
): Promise<readonly string[]> {
  const names = sealedVariables(env);
  if (names.length === 0) return [];

  const problems: UnsealProblem[] = [];
  for (const name of KMS_SETTINGS) {
    if (names.includes(name))
      problems.push({ variable: name, reason: 'cannot be sealed: opening the others needs it' });
    else if (!env[name]?.trim()) problems.push({ variable: name, reason: 'is required while a setting is sealed' });
  }
  const keyArn = env.KMS_KEY_ARN?.trim() ?? '';
  if (keyArn !== '' && !names.includes('KMS_KEY_ARN') && regionOfKeyArn(keyArn) === undefined) {
    problems.push({
      variable: 'KMS_KEY_ARN',
      reason: 'is not the ARN of a KMS key (arn:aws:kms:<region>:<account>:key/<id>)',
    });
  }
  const sealed = new Map<string, Uint8Array>();
  for (const name of names.filter((variable) => !(KMS_SETTINGS as readonly string[]).includes(variable))) {
    const text = (env[name] as string).trim().slice(SEALED_PREFIX.length);
    // Standard base64 with its padding; anything else is a damaged or hand-edited value.
    if (text === '' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
      problems.push({ variable: name, reason: `is not of the form ${SEALED_PREFIX}<base64>` });
      continue;
    }
    sealed.set(name, Buffer.from(text, 'base64'));
  }
  if (problems.length > 0) throw new UnsealError(problems);

  let opener: SealedValueOpener;
  try {
    opener = await openerFor({
      keyArn,
      accessKeyId: (env.KMS_ACCESS_KEY_ID as string).trim(),
      secretAccessKey: (env.KMS_SECRET_ACCESS_KEY as string).trim(),
    });
  } catch (error) {
    throw new UnsealError([{ variable: 'KMS_KEY_ARN', reason: reasonOf(error) }]);
  }
  type Outcome = { readonly name: string } & ({ readonly plain: string } | { readonly reason: string });
  const opened = await Promise.all(
    [...sealed].map(async ([name, ciphertext]): Promise<Outcome> => {
      try {
        return { name, plain: Buffer.from(await opener.open(ciphertext, encryptionContextOf(name))).toString('utf8') };
      } catch (error) {
        return { name, reason: reasonOf(error) };
      }
    }),
  );
  const failed: UnsealProblem[] = [];
  for (const entry of opened) if ('reason' in entry) failed.push({ variable: entry.name, reason: entry.reason });
  if (failed.length > 0) throw new UnsealError(failed);
  for (const entry of opened) if ('plain' in entry) env[entry.name] = entry.plain;
  delete env.KMS_ACCESS_KEY_ID;
  delete env.KMS_SECRET_ACCESS_KEY;
  return [...sealed.keys()];
}

/**
 * Entry-point helper: opens the sealed settings of `process.env`, or prints the problem list and exits with code 1.
 *
 * Why: decision 095: every entry point of the production image calls this before it reads the configuration; a process that
 * skipped it is refused by the configuration itself, which does not accept a value that is still sealed.
 *
 * @returns the names of the variables that were opened
 */
export async function unsealProcessEnvOrExit(): Promise<readonly string[]> {
  try {
    return await unsealEnvironment(process.env);
  } catch (error) {
    // eslint-disable-next-line no-console -- the logger needs a valid config, so this is the last message before exit.
    console.error(error instanceof UnsealError ? error.message : error);
    process.exit(1);
  }
}
