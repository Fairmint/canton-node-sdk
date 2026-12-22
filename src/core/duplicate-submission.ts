/**
 * Canton error ids that refuse a submission because the participant already has one with its change id (user, command
 * id and `actAs` parties): `DUPLICATE_COMMAND` when that one committed, `SUBMISSION_ALREADY_IN_FLIGHT` while it is
 * still being processed. They say nothing was done with this copy, not that the command failed.
 */
const DUPLICATE_SUBMISSION_IDS: ReadonlySet<string> = new Set(['DUPLICATE_COMMAND', 'SUBMISSION_ALREADY_IN_FLIGHT']);

/**
 * Whether a Canton error id means the participant already has the submission. Matched by id: the error category and
 * HTTP 409 they come with also cover certain rejections (an existing contract key, a locked contract).
 */
export function isDuplicateSubmissionId(errorId: string | undefined): boolean {
  return errorId !== undefined && DUPLICATE_SUBMISSION_IDS.has(errorId);
}

/** Canton's error text, `ERROR_ID(category,correlation id): cause`. */
const CANTON_ERROR_TEXT = /^([A-Z][A-Z0-9_]*)\(\d+,/;

/**
 * Whether a Splice validator's error body (`{ error }`) refuses a duplicate. Its wallet API answers 409 without an
 * error id: `CreateTokenStandardTransfer duplicate command` and the like, or Canton's own error text, whose id
 * decides.
 */
export function isDuplicateSubmissionText(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const errorId = CANTON_ERROR_TEXT.exec(text)?.[1];
  return errorId !== undefined ? isDuplicateSubmissionId(errorId) : text.endsWith(' duplicate command');
}
