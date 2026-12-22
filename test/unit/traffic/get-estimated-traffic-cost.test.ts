import type { InteractiveSubmissionPrepareResponse } from '../../../src/clients/ledger-json-api/schemas/api/interactive-submission';
import { getEstimatedTrafficCost } from '../../../src/utils/traffic/get-estimated-traffic-cost';
import { UPDATE_CONFIRMATION_OVERHEAD_BYTES } from '../../../src/utils/traffic/types';

describe('getEstimatedTrafficCost', () => {
  it('should return undefined when costEstimation is not present', () => {
    const preparedTransaction: InteractiveSubmissionPrepareResponse = {
      preparedTransactionHash: 'abc123',
      preparedTransaction: 'tx-data',
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
    };

    const result = getEstimatedTrafficCost(preparedTransaction);
    expect(result).toBeUndefined();
  });

  it('should extract traffic cost from costEstimation with overhead and dollar cost', () => {
    const preparedTransaction: InteractiveSubmissionPrepareResponse = {
      preparedTransactionHash: 'abc123',
      preparedTransaction: 'tx-data',
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
      costEstimation: {
        confirmationRequestTrafficCostEstimation: 1000,
        confirmationResponseTrafficCostEstimation: 500,
        totalTrafficCostEstimation: 1500,
        estimationTimestamp: '2024-01-15T10:30:00Z',
      },
    };

    const result = getEstimatedTrafficCost(preparedTransaction);

    const expectedTotalWithOverhead = 1500 + UPDATE_CONFIRMATION_OVERHEAD_BYTES;
    const expectedCostInCents = (6000 * expectedTotalWithOverhead) / (1024 * 1024);

    expect(result).toEqual({
      requestCost: 1000,
      responseCost: 500,
      totalCost: 1500,
      totalCostWithOverhead: expectedTotalWithOverhead,
      costInCents: expectedCostInCents,
      costInDollars: expectedCostInCents / 100,
      estimatedAt: '2024-01-15T10:30:00Z',
    });
  });

  it('should handle zero traffic costs (still includes overhead)', () => {
    const preparedTransaction: InteractiveSubmissionPrepareResponse = {
      preparedTransactionHash: 'abc123',
      preparedTransaction: 'tx-data',
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
      costEstimation: {
        estimationTimestamp: '2026-07-09T12:00:00Z',
        confirmationRequestTrafficCostEstimation: 0,
        confirmationResponseTrafficCostEstimation: 0,
        totalTrafficCostEstimation: 0,
      },
    };

    const result = getEstimatedTrafficCost(preparedTransaction);

    const expectedTotalWithOverhead = UPDATE_CONFIRMATION_OVERHEAD_BYTES;
    const expectedCostInCents = (6000 * expectedTotalWithOverhead) / (1024 * 1024);

    expect(result).toEqual({
      requestCost: 0,
      responseCost: 0,
      totalCost: 0,
      totalCostWithOverhead: expectedTotalWithOverhead,
      costInCents: expectedCostInCents,
      costInDollars: expectedCostInCents / 100,
      estimatedAt: '2026-07-09T12:00:00Z',
    });
  });

  it('should calculate correct cost for 50KB traffic (example from docs)', () => {
    const preparedTransaction: InteractiveSubmissionPrepareResponse = {
      preparedTransactionHash: 'abc123',
      preparedTransaction: 'tx-data',
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
      costEstimation: {
        estimationTimestamp: '2026-07-09T12:00:00Z',
        confirmationRequestTrafficCostEstimation: 40 * 1024,
        confirmationResponseTrafficCostEstimation: 10 * 1024,
        totalTrafficCostEstimation: 50 * 1024,
      },
    };

    const result = getEstimatedTrafficCost(preparedTransaction);

    expect(result?.totalCost).toBe(50 * 1024);
    expect(result?.totalCostWithOverhead).toBe(55 * 1024);
    // 6000 cents/MB * 55 KB / 1024
    expect(result?.costInCents).toBeCloseTo(322.27, 1);
    expect(result?.costInDollars).toBeCloseTo(3.22, 2);
  });
});
