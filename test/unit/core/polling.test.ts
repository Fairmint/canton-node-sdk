import { waitForCondition } from '../../../src/core/utils/polling';

describe('waitForCondition', () => {
  it('returns immediately when condition is true on first check', async () => {
    const check = jest.fn().mockResolvedValue('success');

    const result = await waitForCondition(check, { timeout: 1000, interval: 100 });

    expect(result).toBe('success');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('polls until condition becomes true', async () => {
    let callCount = 0;
    const check = jest.fn().mockImplementation(async () => {
      callCount++;
      return Promise.resolve(callCount >= 3 ? 'found' : null);
    });

    const result = await waitForCondition(check, { timeout: 5000, interval: 50 });

    expect(result).toBe('found');
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('throws error on timeout with default message', async () => {
    const check = jest.fn().mockResolvedValue(null);

    await expect(waitForCondition(check, { timeout: 100, interval: 30 })).rejects.toThrow(
      'Timeout waiting for condition'
    );
  });

  it('throws error on timeout with custom message', async () => {
    const check = jest.fn().mockResolvedValue(null);

    await expect(
      waitForCondition(check, {
        timeout: 100,
        interval: 30,
        timeoutMessage: 'Custom timeout message',
      })
    ).rejects.toThrow('Custom timeout message');
  });

  it('uses default options when none provided', async () => {
    const check = jest.fn().mockResolvedValue('result');

    const result = await waitForCondition(check);

    expect(result).toBe('result');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('keeps polling on undefined', async () => {
    let callCount = 0;
    const check = jest.fn().mockImplementation(async () => {
      callCount++;
      return Promise.resolve(callCount >= 2 ? 'value' : undefined);
    });

    const result = await waitForCondition(check, { timeout: 1000, interval: 50 });

    expect(result).toBe('value');
    expect(check).toHaveBeenCalledTimes(2);
  });

  it.each([0, '', false])('returns the falsy result %j at once', async (value) => {
    const check = jest.fn().mockResolvedValue(value);

    const result = await waitForCondition(check, { timeout: 1000, interval: 100 });

    expect(result).toBe(value);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('waits for the interval between checks', async () => {
    let callCount = 0;
    const check = jest.fn().mockImplementation(async () => {
      callCount++;
      return Promise.resolve(callCount >= 2 ? 'done' : null);
    });

    const start = Date.now();
    const result = await waitForCondition(check, { timeout: 5000, interval: 50 });
    const elapsed = Date.now() - start;

    expect(result).toBe('done');
    expect(check).toHaveBeenCalledTimes(2);
    expect(elapsed).toBeGreaterThanOrEqual(40);
  });

  it('times out after the specified duration', async () => {
    const check = jest.fn().mockResolvedValue(null);

    const start = Date.now();
    await expect(waitForCondition(check, { timeout: 100, interval: 20, timeoutMessage: 'Timed out' })).rejects.toThrow(
      'Timed out'
    );
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(300);
  });
});
