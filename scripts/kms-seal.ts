// `bun scripts/kms-seal.ts seal <VARIABLE>`: reads a secret on standard input and prints it sealed for that variable (decision 095):
//   the line to put in .env.production is `<VARIABLE>=<what this prints>`. One trailing line break of the input is not part of the secret.
// `bun scripts/kms-seal.ts check`: opens every sealed value of this process's environment and prints their names, never a value.
// Both read KMS_KEY_ARN, KMS_ACCESS_KEY_ID and KMS_SECRET_ACCESS_KEY: for `seal` an identity that may encrypt with the key (the
// operator's), for `check` the one the server holds (decrypt only). docs/OPERATIONS.md section 6, "Sealed settings".
import {
  ENV_VARIABLES,
  KMS_SETTINGS,
  type KmsSettings,
  type SealedValueSealer,
  UnsealError,
  createKmsSealer,
  sealValue,
  sealedVariables,
  unsealEnvironment,
} from '../src/config';

const USAGE = 'usage: bun scripts/kms-seal.ts seal <VARIABLE> < secret   |   bun scripts/kms-seal.ts check';

/** What the command needs from the outside; the tests replace all of it. */
export interface SealCommandDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** reads all of standard input */
  readonly readInput: () => Promise<string>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  /** builds the KMS sealer; defaults to the real one */
  readonly sealerFor?: (settings: KmsSettings) => Promise<SealedValueSealer>;
  /** opens the sealed values of an environment; defaults to the real KMS */
  readonly unseal?: (env: Record<string, string | undefined>) => Promise<readonly string[]>;
}

/**
 * Runs the `seal` or the `check` command.
 *
 * Why: decision 095: an operator seals a secret before it goes into `.env.production`, and checks after a change that the server's
 * identity can open every sealed value. Neither command prints a secret: `seal` prints the ciphertext, `check` prints names.
 *
 * Side effects: one KMS `Encrypt` call (`seal`) or one `Decrypt` call per sealed value (`check`).
 *
 * @param argv the arguments after the script's name
 * @param deps the environment, the input and the output
 * @returns the exit code: 0 done, 1 KMS refused or could not be reached, 64 wrong use
 */
export async function runSealCommand(argv: readonly string[], deps: SealCommandDeps): Promise<number> {
  const [command, variable, ...rest] = argv;
  if (command === 'check' && variable === undefined) {
    const names = sealedVariables(deps.env);
    if (names.length === 0) {
      deps.out('No setting of this environment is sealed.');
      return 0;
    }
    try {
      // A copy: the check must not leave plaintexts in this process's environment for a child to inherit.
      await (deps.unseal ?? unsealEnvironment)({ ...deps.env });
    } catch (error) {
      deps.err(error instanceof UnsealError ? error.message : String(error));
      return 1;
    }
    deps.out(`Opened ${names.length} sealed setting(s): ${names.join(', ')}`);
    return 0;
  }
  if (command !== 'seal' || variable === undefined || rest.length > 0) {
    deps.err(USAGE);
    return 64;
  }
  if (!ENV_VARIABLES.includes(variable)) {
    deps.err(`${variable} is not a variable the application reads (src/config/env.ts).`);
    return 64;
  }
  for (const name of KMS_SETTINGS) {
    if (!deps.env[name]?.trim()) {
      deps.err(`${name} is required.`);
      return 64;
    }
  }
  const plain = (await deps.readInput()).replace(/\r?\n$/, '');
  try {
    const sealer = await (deps.sealerFor ?? createKmsSealer)({
      keyArn: (deps.env.KMS_KEY_ARN as string).trim(),
      accessKeyId: (deps.env.KMS_ACCESS_KEY_ID as string).trim(),
      secretAccessKey: (deps.env.KMS_SECRET_ACCESS_KEY as string).trim(),
    });
    deps.out(await sealValue(variable, plain, sealer));
    return 0;
  } catch (error) {
    if (error instanceof RangeError) {
      deps.err(error.message);
      return 64;
    }
    // The name of the error only: an AWS message can repeat the request.
    deps.err(`Sealing failed (${error instanceof Error ? error.name : 'Error'}).`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(
    await runSealCommand(process.argv.slice(2), {
      env: process.env,
      readInput: () => Bun.stdin.text(),
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    }),
  );
}
