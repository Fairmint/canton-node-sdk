/**
 * Interface ids, choice names and account conventions of the CIP-0112 token standard V2 APIs. Dependency-free, so the
 * browser-safe wallet layer can import it.
 *
 * A standard choice is exercised against the _interface_ id rather than the template id, because that is the contract
 * the choice is defined on. The interface ids are package-name scoped (`#package-name:Module:Interface`), which is what
 * keeps them stable across DAR upgrades.
 */

export const TOKEN_STANDARD_V2_HOLDING_INTERFACE_ID = '#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding';

/** Exercise target for the three choices on a pending V2 transfer instruction. */
export const TOKEN_STANDARD_V2_TRANSFER_INSTRUCTION_INTERFACE_ID =
  '#splice-api-token-transfer-instruction-v2:Splice.Api.Token.TransferInstructionV2:TransferInstruction';

/** Exercise target for the V2 `TransferFactory_Transfer`. */
export const TOKEN_STANDARD_V2_TRANSFER_FACTORY_INTERFACE_ID =
  '#splice-api-token-transfer-instruction-v2:Splice.Api.Token.TransferInstructionV2:TransferFactory';

/**
 * V2 choice names as the Ledger JSON API spells them in an `ExerciseCommand`. They are the V1 names, but every V2
 * choice takes `actors` beside `extraArgs`.
 */
export const TokenStandardV2Choice = {
  transfer: 'TransferFactory_Transfer',
  transferInstructionAccept: 'TransferInstruction_Accept',
  transferInstructionReject: 'TransferInstruction_Reject',
  transferInstructionWithdraw: 'TransferInstruction_Withdraw',
} as const;

/** The `TransferInstructionView.availableActions` keys (`TransferInstructionAction` constructors) the standard defines. */
export const TokenStandardV2TransferInstructionAction = {
  accept: 'TIA_Accept',
  reject: 'TIA_Reject',
  withdraw: 'TIA_Withdraw',
  custom: 'TIA_Custom',
} as const;

/** The prefix of the metadata keys and special account ids CIP-0112 defines (`tokenStandardV2Namespace`). */
export const TOKEN_STANDARD_V2_NAMESPACE = 'cip-112/';

/**
 * The id of the special account a mint comes from (`mintAccount`: no owner, no provider). A mint offer is a transfer
 * instruction whose sender is this account.
 */
export const TOKEN_STANDARD_V2_MINT_ACCOUNT_ID = `${TOKEN_STANDARD_V2_NAMESPACE}mint`;

/** The id of the special account a burn goes to (`burnAccount`: no owner, no provider). */
export const TOKEN_STANDARD_V2_BURN_ACCOUNT_ID = `${TOKEN_STANDARD_V2_NAMESPACE}burn`;

/**
 * The stub party a V2 contract names as the owner of a special account (the mint or burn account) when it is read
 * through a V1 interface (`specialAccountOwnerStubV1`): a mint offer read through its V1 `TransferInstruction` view has
 * this sender. Not a real party: nothing can act as it.
 */
export const TOKEN_STANDARD_V1_SPECIAL_ACCOUNT_OWNER_STUB =
  'cip-112_no-owner::1220000000000000000000000000000000000000000000000000000000000000abcd';

/**
 * The V1 metadata key that carries a special account's id when a V2 transfer is read through V1 (`accountToMeta
 * "sender"`): `cip-112/sender.id`, `cip-112/mint` on a mint offer.
 */
export const TOKEN_STANDARD_V2_SENDER_ACCOUNT_ID_META_KEY = `${TOKEN_STANDARD_V2_NAMESPACE}sender.id`;
