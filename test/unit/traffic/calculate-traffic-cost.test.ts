import { calculateTrafficCostInCents, calculateTrafficCostInDollars } from '../../../src/utils/traffic/types';

const MB = 1024 * 1024;

describe('traffic cost calculation helpers', () => {
  it.each([
    { bytes: 0, cents: 0 },
    { bytes: 55 * 1024, cents: 322.27 },
    { bytes: MB, cents: 6000 },
    { bytes: MB, pricePerMb: 10000, cents: 10000 },
  ])('prices $bytes bytes at $pricePerMb cents/MB (default 6000) as $cents cents', ({ bytes, pricePerMb, cents }) => {
    expect(calculateTrafficCostInCents(bytes, pricePerMb)).toBeCloseTo(cents, 1);
    expect(calculateTrafficCostInDollars(bytes, pricePerMb)).toBeCloseTo(cents / 100, 2);
  });
});
