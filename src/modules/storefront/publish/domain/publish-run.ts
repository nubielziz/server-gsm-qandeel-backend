// What the workers of a publish run share (feature 31, plan 31 sections 6.1 and 6.2): the errors that earn a row a second try, the text a
// run keeps for an unexpected error and the label of its audit rows. No database, no clock.
import { safeErrorText } from '../../../../common/errors';
import { pgErrorInfo } from '../../../../infra/db/pg-errors';
import { MAX_RUN_ERROR_LENGTH } from './publish-item';

/** The SQLSTATEs of a transaction that lost to another one and is worth running again: a deadlock and a serialization failure. */
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set(['40P01', '40001']);

/**
 * Tells whether a row's transaction failed only because it lost to another transaction.
 *
 * Why: plan 31 section 6.2 and fact 20: `runInTransaction` does not retry a deadlock or a serialization failure, and such a
 * failure says nothing about the row, so it is tried once more before it counts as a failed row.
 *
 * @param error whatever the row's transaction threw
 * @returns true for SQLSTATE `40P01` or `40001`
 */
export function isRetryableConflict(error: unknown): boolean {
  const code = pgErrorInfo(error)?.code;
  return code !== undefined && RETRYABLE_SQLSTATES.has(code);
}

/**
 * Runs a row's transaction, and once more when it lost to another transaction.
 *
 * Why: plan 31 section 6.2: one retry and no more, so a row that keeps losing ends as a failed row and the run goes on. The
 * work is a whole transaction: the failed try rolled back, so the retry starts from nothing.
 *
 * @param work the row's transaction
 * @returns what it returned
 * @throws whatever the last try threw
 */
export async function retryingConflictOnce<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isRetryableConflict(error)) throw error;
    return work();
  }
}

/**
 * The text a run keeps for an unexpected error (`error`).
 *
 * Why: the console shows it to staff, so a database error is reduced to its SQLSTATE and constraint (the driver's message carries the
 * statement), as Quick add does; any other error keeps its message with any statement text cut out, so a failure without a SQLSTATE stores no
 * statement either (decision 054). The full error goes to the log.
 *
 * @param error whatever was thrown
 * @returns the text, at most `MAX_RUN_ERROR_LENGTH` characters
 */
export function runErrorText(error: unknown): string {
  const database = pgErrorInfo(error);
  const message = database
    ? `Database error ${database.code}${database.constraint ? ` (${database.constraint})` : ''}.`
    : error instanceof Error && safeErrorText(error).trim() !== ''
      ? safeErrorText(error).trim()
      : 'unexpected error';
  return message.slice(0, MAX_RUN_ERROR_LENGTH);
}

/**
 * The label of a run in the audit log.
 *
 * Why: plan 31 section 6.6: every audit row about a run (`entity_type = 'publish_run'`) carries this label.
 *
 * @param runId the run
 * @returns `Publish run #<id>`
 */
export function publishRunLabel(runId: number): string {
  return `Publish run #${runId}`;
}
