import {
  extractAppRewardCoupons,
  extractConsumedAppRewardCoupons,
  extractFeaturedAppActivityMarkers,
  extractIssuingMiningRounds,
  findInputAppRewardAmount,
  findSpliceAmuletCreatedEvents,
  isSpliceAmuletEvent,
  parseAppRewardCoupon,
  SpliceAmuletTemplate,
} from '../../../src/utils/amulet/amulet-events';
import { TransactionParseError, TransactionParseErrorCode } from '../../../src/utils/parsers/event-parser';

const PKG = 'a1'.repeat(32);
const DSO = 'DSO::1220dso';
const PROVIDER = 'provider::1220provider';
const BENEFICIARY = 'beneficiary::1220beneficiary';

// Payloads use the Ledger JSON API's Daml-LF encoding: Decimal and Int as strings, Optional as value or null.
function created(
  contractId: string,
  entity: string,
  createArgument: unknown,
  nodeId: number,
  packageName = 'splice-amulet'
): { CreatedEvent: Record<string, unknown> } {
  return {
    CreatedEvent: {
      offset: 100,
      nodeId,
      contractId,
      templateId: `${PKG}:${entity}`,
      packageName,
      createArgument,
      witnessParties: [DSO],
      signatories: [DSO],
      observers: [],
    },
  };
}

function archived(contractId: string, entity: string, nodeId: number): { ArchivedEvent: Record<string, unknown> } {
  return {
    ArchivedEvent: { offset: 100, nodeId, contractId, templateId: `${PKG}:${entity}`, packageName: 'splice-amulet' },
  };
}

function exercised(
  contractId: string,
  entity: string,
  choice: string,
  consuming: boolean,
  nodeId: number
): { ExercisedEvent: Record<string, unknown> } {
  return {
    ExercisedEvent: {
      offset: 100,
      nodeId,
      contractId,
      templateId: `${PKG}:${entity}`,
      packageName: 'splice-amulet',
      choice,
      choiceArgument: {},
      actingParties: [DSO],
      consuming,
      witnessParties: [DSO],
      lastDescendantNodeId: nodeId,
      exerciseResult: {},
    },
  };
}

const transaction = (...events: unknown[]): { transaction: { updateId: string; events: unknown[] } } => ({
  transaction: { updateId: 'update-1', events },
});

const markerPayload = { dso: DSO, provider: PROVIDER, beneficiary: BENEFICIARY, weight: '0.5000000000' };
const couponPayload = {
  dso: DSO,
  provider: PROVIDER,
  featured: true,
  amount: '12.5000000000',
  round: { number: '4021' },
  beneficiary: BENEFICIARY,
};
const roundPayload = {
  dso: DSO,
  round: { number: '4021' },
  issuancePerValidatorRewardCoupon: '0.2000000000',
  issuancePerFeaturedAppRewardCoupon: '100.0000000000',
  issuancePerUnfeaturedAppRewardCoupon: '0.6000000000',
  issuancePerSvRewardCoupon: '1.5000000000',
  opensAt: '2026-12-16T12:00:00Z',
  targetClosesAt: '2026-12-16T12:20:00.123456Z',
  optIssuancePerValidatorFaucetCoupon: '2.8000000000',
};

describe('Splice Amulet event readers', () => {
  test('reads a featured app activity marker', () => {
    expect(
      extractFeaturedAppActivityMarkers(
        transaction(created('marker-1', 'Splice.Amulet:FeaturedAppActivityMarker', markerPayload, 3))
      )
    ).toEqual([
      {
        contractId: 'marker-1',
        templateId: `${PKG}:Splice.Amulet:FeaturedAppActivityMarker`,
        packageName: 'splice-amulet',
        nodeId: 3,
        dso: DSO,
        provider: PROVIDER,
        beneficiary: BENEFICIARY,
        weight: '0.5000000000',
      },
    ]);
  });

  test('reads an app reward coupon, keeping the amount exact', () => {
    expect(
      extractAppRewardCoupons(transaction(created('coupon-1', 'Splice.Amulet:AppRewardCoupon', couponPayload, 1)))
    ).toEqual([
      {
        contractId: 'coupon-1',
        templateId: `${PKG}:Splice.Amulet:AppRewardCoupon`,
        packageName: 'splice-amulet',
        nodeId: 1,
        dso: DSO,
        provider: PROVIDER,
        beneficiary: BENEFICIARY,
        hasExplicitBeneficiary: true,
        featured: true,
        amount: '12.5000000000',
        round: 4021,
      },
    ]);
  });

  test.each([null, undefined])('a coupon with beneficiary %p pays its provider', (beneficiary) => {
    const payload: Record<string, unknown> = { ...couponPayload, beneficiary };
    if (beneficiary === undefined) delete payload['beneficiary'];

    const [coupon] = extractAppRewardCoupons(
      transaction(created('coupon-1', 'Splice.Amulet:AppRewardCoupon', payload, 1))
    );

    expect(coupon).toMatchObject({ beneficiary: PROVIDER, hasExplicitBeneficiary: false });
  });

  test('reads an issuing mining round, with and without the CIP-3 faucet rate', () => {
    const withoutFaucet = { ...roundPayload, optIssuancePerValidatorFaucetCoupon: null };
    const rounds = extractIssuingMiningRounds(
      transaction(
        created('round-1', 'Splice.Round:IssuingMiningRound', roundPayload, 1),
        created('round-2', 'Splice.Round:IssuingMiningRound', withoutFaucet, 2)
      )
    );

    expect(rounds[0]).toEqual({
      contractId: 'round-1',
      templateId: `${PKG}:Splice.Round:IssuingMiningRound`,
      packageName: 'splice-amulet',
      nodeId: 1,
      dso: DSO,
      round: 4021,
      issuancePerValidatorRewardCoupon: '0.2000000000',
      issuancePerFeaturedAppRewardCoupon: '100.0000000000',
      issuancePerUnfeaturedAppRewardCoupon: '0.6000000000',
      issuancePerSvRewardCoupon: '1.5000000000',
      issuancePerValidatorFaucetCoupon: '2.8000000000',
      opensAt: '2026-12-16T12:00:00Z',
      targetClosesAt: '2026-12-16T12:20:00.123456Z',
    });
    expect(rounds[1]).not.toHaveProperty('issuancePerValidatorFaucetCoupon');
  });

  test('picks only its own template from a mixed transaction', () => {
    const tx = transaction(
      created('marker-1', 'Splice.Amulet:FeaturedAppActivityMarker', markerPayload, 1),
      created('coupon-1', 'Splice.Amulet:AppRewardCoupon', couponPayload, 2),
      created('round-1', 'Splice.Round:IssuingMiningRound', roundPayload, 3)
    );

    expect(extractFeaturedAppActivityMarkers(tx).map((c) => c.contractId)).toEqual(['marker-1']);
    expect(extractAppRewardCoupons(tx).map((c) => c.contractId)).toEqual(['coupon-1']);
    expect(extractIssuingMiningRounds(tx).map((c) => c.contractId)).toEqual(['round-1']);
  });

  test('ignores a same-named template from another package or module', () => {
    const tx = transaction(
      created('other-pkg', 'Splice.Amulet:AppRewardCoupon', couponPayload, 1, 'my-app'),
      created('other-module', 'MyApp.Rewards:AppRewardCoupon', couponPayload, 2)
    );

    expect(extractAppRewardCoupons(tx)).toEqual([]);
  });

  test('matches an event that does not name its package by module and template', () => {
    expect(
      isSpliceAmuletEvent({ templateId: `${PKG}:Splice.Amulet:AppRewardCoupon` }, SpliceAmuletTemplate.AppRewardCoupon)
    ).toBe(true);
    expect(
      isSpliceAmuletEvent(
        { templateId: '#splice-amulet:Splice.Amulet:AppRewardCoupon' },
        SpliceAmuletTemplate.AppRewardCoupon
      )
    ).toBe(true);
  });

  test.each([
    ['a non-numeric amount', { amount: 'twelve' }, 'amount'],
    ['a numeric amount', { amount: 12.5 }, 'amount'],
    ['a missing round', { round: undefined }, 'round'],
    ['a numeric round number', { round: { number: 4021 } }, 'round.number'],
    ['a string featured flag', { featured: 'false' }, 'featured'],
  ])('rejects a coupon with %s, naming the contract and field', (_label, override, field) => {
    const tx = transaction(
      created('coupon-bad', 'Splice.Amulet:AppRewardCoupon', { ...couponPayload, ...override }, 7)
    );

    let thrown: unknown;
    try {
      extractAppRewardCoupons(tx);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TransactionParseError);
    expect(thrown).toMatchObject({
      code: TransactionParseErrorCode.MALFORMED_CONTRACT_PAYLOAD,
      context: { contractId: 'coupon-bad', field, nodeId: 7 },
    });
    expect((thrown as Error).message).toContain(`coupon-bad: ${field}:`);
  });

  test('rejects a template id that names another package by name', () => {
    expect(
      isSpliceAmuletEvent({ templateId: '#my-app:Splice.Amulet:AppRewardCoupon' }, SpliceAmuletTemplate.AppRewardCoupon)
    ).toBe(false);
  });

  test.each([
    ['an opensAt without a timezone', { opensAt: '2026-12-16T12:00:00' }, 'opensAt'],
    ['a round number past the safe-integer range', { round: { number: '9007199254740993' } }, 'round.number'],
    ['a numeric issuance rate', { issuancePerFeaturedAppRewardCoupon: 100 }, 'issuancePerFeaturedAppRewardCoupon'],
  ])('rejects an issuing mining round with %s', (_label, override, field) => {
    const tx = transaction(
      created('round-bad', 'Splice.Round:IssuingMiningRound', { ...roundPayload, ...override }, 2)
    );

    expect(() => extractIssuingMiningRounds(tx)).toThrow(`round-bad: ${field}:`);
  });

  test('lets a caller skip one malformed coupon and keep the rest', () => {
    const tx = transaction(
      created('coupon-bad', 'Splice.Amulet:AppRewardCoupon', { ...couponPayload, amount: 'x' }, 1),
      created('coupon-good', 'Splice.Amulet:AppRewardCoupon', couponPayload, 2)
    );

    const good = findSpliceAmuletCreatedEvents(tx, SpliceAmuletTemplate.AppRewardCoupon).flatMap((event) => {
      try {
        return [parseAppRewardCoupon(event)];
      } catch {
        return [];
      }
    });

    expect(good.map((c) => c.contractId)).toEqual(['coupon-good']);
  });

  test('lists each consumed coupon once, with the choice when the exercise is visible', () => {
    const tx = transaction(
      exercised('coupon-1', 'Splice.Amulet:AppRewardCoupon', 'AppRewardCoupon_DsoExpire', true, 1),
      archived('coupon-1', 'Splice.Amulet:AppRewardCoupon', 1),
      archived('coupon-2', 'Splice.Amulet:AppRewardCoupon', 2),
      exercised('coupon-3', 'Splice.Amulet:AppRewardCoupon', 'NonConsumingView', false, 3),
      exercised('coupon-4', 'Splice.Amulet:AppRewardCoupon', 'Archive', true, 5),
      archived('amulet-1', 'Splice.Amulet:Amulet', 4)
    );

    const consumed = extractConsumedAppRewardCoupons(tx);

    expect(consumed.map(({ contractId, choice }) => ({ contractId, choice }))).toEqual([
      { contractId: 'coupon-1', choice: 'AppRewardCoupon_DsoExpire' },
      { contractId: 'coupon-4', choice: 'Archive' },
      { contractId: 'coupon-2', choice: undefined },
    ]);
    expect(consumed[0]?.exercise?.consuming).toBe(true);
  });
});

describe('findInputAppRewardAmount', () => {
  const withResult = (
    event: { ExercisedEvent: Record<string, unknown> },
    exerciseResult: unknown
  ): { ExercisedEvent: Record<string, unknown> } => ({ ExercisedEvent: { ...event.ExercisedEvent, exerciseResult } });
  const summary = (inputAppRewardAmount: unknown): Record<string, unknown> => ({
    inputAppRewardAmount,
    inputAmuletAmount: '3.0000000000',
  });

  it('reads an AmuletRules_Transfer summary as a Decimal string', () => {
    const tx = transaction(
      exercised('coupon-1', 'Splice.Amulet:AppRewardCoupon', 'Archive', true, 2),
      withResult(exercised('rules', 'Splice.AmuletRules:AmuletRules', 'AmuletRules_Transfer', false, 1), {
        round: { number: '4021' },
        summary: summary('0.1234567891'),
      })
    );

    expect(findInputAppRewardAmount(tx)).toBe('0.1234567891');
  });

  it('reads the TransferResult a choice returns as transferResult', () => {
    const tx = transaction(
      withResult(
        exercised('rules', 'Splice.AmuletRules:AmuletRules', 'AmuletRules_CreateTransferPreapproval', false, 0),
        { transferPreapprovalCid: 'preapproval', transferResult: { summary: summary('7.5000000000') } }
      )
    );

    expect(findInputAppRewardAmount(tx)).toBe('7.5000000000');
  });

  it('reads the TransferResult a choice returns as result', () => {
    const tx = transaction(
      withResult(
        exercised('preapproval', 'Splice.AmuletRules:TransferPreapproval', 'TransferPreapproval_Send', false, 0),
        {
          result: { summary: summary('4.2500000000') },
          meta: { values: {} },
        }
      )
    );

    expect(findInputAppRewardAmount(tx)).toBe('4.2500000000');
  });

  it('reads a completed transfer in a wallet batch', () => {
    const tx = transaction(
      withResult(
        exercised('install', 'Splice.Wallet.Install:WalletAppInstall', 'WalletAppInstall_ExecuteBatch', false, 0),
        {
          outcomes: [
            { tag: 'COO_Error', value: {} },
            { tag: 'COO_CompleteAcceptedTransfer', value: { _1: { summary: summary('2.0000000000') } } },
          ],
        }
      )
    );

    expect(findInputAppRewardAmount(tx)).toBe('2.0000000000');
  });

  it('takes the first summary in node order', () => {
    const tx = transaction(
      withResult(exercised('a', 'Splice.AmuletRules:AmuletRules', 'AmuletRules_Transfer', false, 0), {
        summary: summary('1.0000000000'),
      }),
      withResult(exercised('b', 'Splice.AmuletRules:AmuletRules', 'AmuletRules_Transfer', false, 1), {
        summary: summary('9.0000000000'),
      })
    );

    expect(findInputAppRewardAmount(tx)).toBe('1.0000000000');
  });

  it('is undefined for a coupon expiry, which redeems nothing', () => {
    const tx = transaction(
      exercised('coupon-1', 'Splice.Amulet:AppRewardCoupon', 'AppRewardCoupon_DsoExpire', true, 0)
    );

    expect(findInputAppRewardAmount(tx)).toBeUndefined();
  });

  it('skips a summary whose amount is not a Daml Decimal string', () => {
    const tx = transaction(
      withResult(exercised('rules', 'Splice.AmuletRules:AmuletRules', 'AmuletRules_Transfer', false, 0), {
        summary: summary(0.5),
      })
    );

    expect(findInputAppRewardAmount(tx)).toBeUndefined();
  });
});
