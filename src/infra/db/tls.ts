// TLS to PostgreSQL (decision 094): what a pg pool or client is given so that it encrypts the connection and checks who answers. The
// trust is the installation's own authority, read from the file that DATABASE_CA_FILE names; without that setting a connection has
// no TLS (development, the test suites, a database on this machine).
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AppConfig } from '../../config';

/**
 * The `ssl` options of a pg pool or client.
 *
 * Why: decision 094: every client checks the database server the way libpq's `verify-full` does. The driver trusts `ca` and no
 * other authority, and with `rejectUnauthorized` it also refuses a certificate that lacks the host name it connected to.
 */
export interface DatabaseTls {
  /** The authority's certificate as PEM text: the only authority the connection trusts. */
  readonly ca: string;
  /** Always true: a certificate of another authority, or one for another name, ends the connection. */
  readonly rejectUnauthorized: true;
}

/** How many days before the authority's certificate ends a process starts to warn at boot (decision 094). */
export const DATABASE_TLS_WARN_DAYS = 60;

/**
 * Reads the end date of a certificate.
 *
 * @param pem the certificate as PEM text (of several in one text, the first)
 * @returns the last moment the certificate is valid
 * @throws {Error} when the text is not a certificate
 */
function certificateEnd(pem: string): Date {
  return new Date(new X509Certificate(pem).validTo);
}

/**
 * Reads the authority's certificate and builds the TLS options of a database connection.
 *
 * Why: decision 094: the authority is made for one installation (`deploy/postgres/make-tls.sh`), so it reaches a process as a file.
 * A file that is missing or is not a certificate stops the caller with the variable's name, because the alternative would be a
 * connection that trusts nothing in particular.
 *
 * @param caFile the path `DATABASE_CA_FILE` names; undefined when TLS is not configured
 * @returns the options for `ssl`, or undefined without a path (the connection then has no TLS)
 * @throws {Error} when the file cannot be read or does not hold a certificate
 */
export function readDatabaseTls(caFile: string | undefined): DatabaseTls | undefined {
  if (caFile === undefined) return undefined;
  let ca: string;
  try {
    ca = readFileSync(caFile, 'utf8');
  } catch (error) {
    const reason = error instanceof Error && 'code' in error ? String(error.code) : 'unreadable';
    throw new Error(
      `DATABASE_CA_FILE: cannot read ${caFile} (${reason}); it must name the certificate of the database's authority`,
      { cause: error },
    );
  }
  try {
    certificateEnd(ca);
  } catch {
    throw new Error(`DATABASE_CA_FILE: ${caFile} does not hold a certificate in PEM form`);
  }
  return { ca, rejectUnauthorized: true };
}

/**
 * The TLS options of this process's database connections.
 *
 * Why: decision 094: the API, the worker and the migration job connect the same way, so they all ask here. Under `NODE_ENV=test`
 * the configuration carries no path, and the test database is reached without TLS.
 *
 * @param config the process configuration
 * @returns the options for `ssl`, or undefined when `DATABASE_CA_FILE` is not set
 * @throws {Error} when the file cannot be read or does not hold a certificate
 */
export function databaseTlsFor(config: AppConfig): DatabaseTls | undefined {
  return readDatabaseTls(config.database.caFile);
}

/**
 * Says when the authority's certificate is close to its end, or past it.
 *
 * Why: decision 094: on the day the certificate ends every connection to the database is refused, so the whole application stops.
 * The server's certificate is made in the same run as the authority's and ends with it, so the file a client holds tells the date.
 *
 * @param tls the options {@link readDatabaseTls} returned
 * @param now the current time
 * @returns the warning to log, or undefined while the end is {@link DATABASE_TLS_WARN_DAYS} days away or more
 */
export function databaseTlsWarning(tls: DatabaseTls, now: Date): string | undefined {
  const end = certificateEnd(tls.ca);
  const days = Math.floor((end.getTime() - now.getTime()) / 86_400_000);
  if (days >= DATABASE_TLS_WARN_DAYS) return undefined;
  const day = end.toISOString().slice(0, 10);
  const fix = 'renew it with deploy/postgres/make-tls.sh --renew (docs/OPERATIONS.md section 6, "TLS to PostgreSQL")';
  return days < 0
    ? `The certificate of the database's authority (DATABASE_CA_FILE) ended on ${day}: connections to the database are refused; ${fix}`
    : `The certificate of the database's authority (DATABASE_CA_FILE) ends on ${day}, in ${days} day(s): after that day every connection to the database is refused; ${fix}`;
}
