import { describe, expect, it } from 'vitest';
import { computeBackoffDelay, withRetry } from '../src/core/retry';
import { AppError, PermanentError, RetryableError, httpError } from '../src/core/errors';

describe('backoff', () => {
  it('uses 1s/2s/4s base delays with ±25% jitter', () => {
    expect(computeBackoffDelay(1, { random: () => 0.5 })).toBe(1000);
    expect(computeBackoffDelay(2, { random: () => 0.5 })).toBe(2000);
    expect(computeBackoffDelay(3, { random: () => 0.5 })).toBe(4000);
    const low = computeBackoffDelay(1, { random: () => 0 });
    const high = computeBackoffDelay(1, { random: () => 1 });
    expect(low).toBe(750);
    expect(high).toBe(1250);
  });

  it('caps delays at 30s', () => {
    expect(computeBackoffDelay(20, { random: () => 0.5 })).toBe(30000);
  });
});

describe('withRetry', () => {
  it('retries retryable failures up to 3 times and succeeds', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const retries: number[] = [];
    const value = await withRetry(
      async () => {
        calls++;
        if (calls < 4) throw new RetryableError('boom');
        return 'ok';
      },
      {
        retries: 3,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        random: () => 0.5,
        onRetry: (r) => retries.push(r.retry),
      },
    );
    expect(value).toBe('ok');
    expect(calls).toBe(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(retries).toEqual([1, 2, 3]);
  });

  it('gives up after the retry budget and rethrows the last error', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new RetryableError('still down');
        },
        { retries: 3, sleep: async () => undefined, random: () => 0.5 },
      ),
    ).rejects.toMatchObject({ code: 'E_NETWORK', retryable: true });
    expect(calls).toBe(4);
  });

  it('does not retry permanent errors', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new PermanentError('nope', 'E_NOT_FOUND');
        },
        { retries: 3, sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    expect(calls).toBe(1);
  });

  it('does not retry cancelled errors', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new AppError('E_CANCELED', 'canceled');
        },
        { retries: 3, sleep: async () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'E_CANCELED' });
    expect(calls).toBe(1);
  });

  it('honours a custom shouldRetry', async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new RetryableError('custom');
        },
        { retries: 3, sleep: async () => undefined, shouldRetry: () => false },
      ),
    ).rejects.toThrow('custom');
    expect(calls).toBe(1);
  });
});

describe('httpError mapping', () => {
  it('retries only transient statuses', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      const err = httpError(status, 'x');
      expect(err.retryable, String(status)).toBe(true);
    }
    for (const status of [400, 403, 404, 410]) {
      const err = httpError(status, 'x');
      expect(err.retryable, String(status)).toBe(false);
    }
    expect(httpError(401, 'x').code).toBe('E_LOGIN_REQUIRED');
    expect(httpError(404, 'x').code).toBe('E_NOT_FOUND');
    expect(httpError(451, 'x').code).toBe('E_GEO_BLOCKED');
  });
});
