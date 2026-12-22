/**
 * Whose events a ledger read returns: those of a list of parties, or those of every party the participant hosts.
 *
 * A party missing from a list, such as one allocated later, is left out without any error. `{ anyParty: true }` sends
 * `filtersForAnyParty`, which covers every party on the participant, including later ones. It needs the user's
 * `CanReadAsAnyParty` right; check it with `assertCanReadAsAnyParty` before a long read.
 */
import { z } from 'zod';
import { isRecord } from '../../../../../core/utils/type-guards';

/** Read as the listed parties (`filtersByParty`). */
export interface PartiesScope {
  readonly parties: string[];
  readonly anyParty?: never;
}

/** Read as every party the participant hosts (`filtersForAnyParty`). Needs the `CanReadAsAnyParty` right. */
export interface AnyPartyScope {
  readonly anyParty: true;
  readonly parties?: never;
}

/** Whose events a format selects: `{ parties }` or `{ anyParty: true }`, never both. */
export type PartyScope = AnyPartyScope | PartiesScope;

export function isAnyPartyScope(scope: PartyScope): scope is AnyPartyScope {
  return scope.anyParty === true;
}

/**
 * A schema that rejects `anyParty` with any value other than `true`, and `anyParty` together with the party-list key
 * the operation uses (`parties` or `readAs`). Pipe it into the operation's `z.discriminatedUnion('anyParty',
 * [partyListSchema, anyPartySchema])`: it runs first, so the caller sees its message rather than a discriminator
 * mismatch.
 */
export function partyScopeGuard(listKey: 'parties' | 'readAs'): z.ZodType<unknown> {
  return z.unknown().superRefine((value, ctx) => {
    if (!isRecord(value) || value['anyParty'] === undefined) return;
    if (value['anyParty'] !== true) {
      ctx.addIssue({ code: 'custom', path: ['anyParty'], message: 'anyParty must be true when it is given' });
    } else if (value[listKey] !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['anyParty'],
        message: `pass either anyParty: true or ${listKey}, not both`,
      });
    }
  });
}
