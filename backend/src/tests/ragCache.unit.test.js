import { jest } from '@jest/globals';

const redisGet = jest.fn();
const redisSet = jest.fn();
jest.unstable_mockModule('../config/redis.js', () => ({
  default: { get: redisGet, set: redisSet },
}));

const { cachedRetrieveAndAnswer } = await import('../utils/ragCache.js');
const {
  getCacheMetrics,
  resetCacheMetrics,
} = await import('../utils/cacheMetrics.js');

describe('cachedRetrieveAndAnswer', () => {
  beforeEach(() => {
    resetCacheMetrics();
    redisGet.mockReset();
    redisSet.mockReset();
    redisSet.mockResolvedValue('OK');
  });

  it('returns cached answers without invoking retrieval', async () => {
    const answer = { answer: 'From cache', sources: ['docs.md'] };
    redisGet.mockResolvedValue(JSON.stringify(answer));
    const retrieve = jest.fn();
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await expect(cachedRetrieveAndAnswer('  TeamForge   docs ', retrieve))
        .resolves.toEqual({ ...answer, cached: true });
    } finally {
      logSpy.mockRestore();
    }

    expect(redisGet).toHaveBeenCalledWith(expect.stringMatching(/^rag:answer:[a-f0-9]{64}$/));
    expect(retrieve).not.toHaveBeenCalled();
    expect(redisSet).not.toHaveBeenCalled();
    expect(getCacheMetrics()).toMatchObject({ hits: 1, misses: 0, redisErrors: 0 });
  });

  it('retrieves and caches a miss with the configured expiration', async () => {
    const answer = { answer: 'Retrieved answer', sources: ['guide.md'] };
    redisGet.mockResolvedValue(null);
    const retrieve = jest.fn().mockResolvedValue(answer);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    let result;
    try {
      result = await cachedRetrieveAndAnswer('TeamForge guide', retrieve);
    } finally {
      logSpy.mockRestore();
    }

    expect(result).toEqual({ ...answer, cached: false });
    expect(retrieve).toHaveBeenCalledWith('TeamForge guide');
    expect(redisSet).toHaveBeenCalledWith(
      expect.stringMatching(/^rag:answer:[a-f0-9]{64}$/),
      JSON.stringify(answer),
      'EX',
      3600
    );
    expect(getCacheMetrics()).toMatchObject({ hits: 0, misses: 1, redisErrors: 0 });
  });

  it('returns the retrieved answer when Redis reads fail', async () => {
    redisGet.mockRejectedValue(new Error('Redis unavailable'));
    const answer = { answer: 'Available without cache', sources: [] };
    const retrieve = jest.fn().mockResolvedValue(answer);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(cachedRetrieveAndAnswer('question', retrieve))
        .resolves.toEqual({ ...answer, cached: false });
    } finally {
      errorSpy.mockRestore();
    }

    expect(retrieve).toHaveBeenCalledWith('question');
    expect(redisSet).not.toHaveBeenCalled();
    expect(getCacheMetrics()).toMatchObject({
      hits: 0,
      misses: 0,
      totalLookups: 0,
      hitRatePercent: null,
      redisErrors: 1,
    });
  });

  it('falls back to retrieval when a cached value cannot be decoded', async () => {
    redisGet.mockResolvedValue('{invalid json');
    const answer = { answer: 'Recovered answer', sources: [] };
    const retrieve = jest.fn().mockResolvedValue(answer);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(cachedRetrieveAndAnswer('question', retrieve))
        .resolves.toEqual({ ...answer, cached: false });
      expect(redisSet).not.toHaveBeenCalled();
      expect(getCacheMetrics()).toMatchObject({
        hits: 0,
        misses: 1,
        totalLookups: 1,
        redisErrors: 0,
      });
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }

    expect(retrieve).toHaveBeenCalledWith('question');
  });

  it('returns the retrieved answer if Redis writes fail after a cache miss', async () => {
    redisGet.mockResolvedValue(null);
    redisSet.mockRejectedValue(new Error('Redis write failed'));
    const answer = { answer: 'Retrieved despite cache failure', sources: ['source'] };
    const retrieve = jest.fn().mockResolvedValue(answer);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(cachedRetrieveAndAnswer('question', retrieve))
        .resolves.toEqual({ ...answer, cached: false });
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }

    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(redisSet).toHaveBeenCalledTimes(1);
    expect(getCacheMetrics()).toMatchObject({ hits: 0, misses: 1, redisErrors: 1 });
  });
});
