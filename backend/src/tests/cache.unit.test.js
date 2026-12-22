import { jest } from '@jest/globals';

const redis = {
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
};

jest.unstable_mockModule('../config/redis.js', () => ({ default: redis }));

const { cacheGet, cacheSet, cacheDel, boardCacheKey } = await import('../utils/cache.js');
const {
  getCacheMetrics,
  resetCacheMetrics,
} = await import('../utils/cacheMetrics.js');

describe('Redis cache helpers', () => {
  beforeEach(() => {
    resetCacheMetrics();
    redis.get.mockReset();
    redis.set.mockReset();
    redis.del.mockReset();
  });

  it('parses cached values and maps absent or malformed values to cache misses', async () => {
    redis.get.mockResolvedValueOnce('{"board":"value"}');
    redis.get.mockResolvedValueOnce(null);
    redis.get.mockResolvedValueOnce('{bad json');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(cacheGet('board:1')).resolves.toEqual({ board: 'value' });
      await expect(cacheGet('board:missing')).resolves.toBeNull();
      await expect(cacheGet('board:bad')).resolves.toBeNull();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(getCacheMetrics()).toEqual({
        hits: 1,
        misses: 2,
        totalLookups: 3,
        hitRatePercent: 33.33,
        redisErrors: 0,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('writes JSON with the default or requested TTL and deletes keys', async () => {
    await cacheSet('board:1', { tasks: [] });
    await cacheSet('board:2', { tasks: ['x'] }, 30);
    await cacheDel('board:1');

    expect(redis.set).toHaveBeenNthCalledWith(1, 'board:1', '{"tasks":[]}', 'EX', 300);
    expect(redis.set).toHaveBeenNthCalledWith(2, 'board:2', '{"tasks":["x"]}', 'EX', 30);
    expect(redis.del).toHaveBeenCalledWith('board:1');
    expect(boardCacheKey('p1')).toBe('board:p1');
  });

  it('logs Redis command failures without rejecting callers', async () => {
    redis.get.mockRejectedValue(new Error('read failed'));
    redis.set.mockRejectedValue(new Error('write failed'));
    redis.del.mockRejectedValue(new Error('delete failed'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(cacheGet('key')).resolves.toBeNull();
      await expect(cacheSet('key', 'value')).resolves.toBeUndefined();
      await expect(cacheDel('key')).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledTimes(3);
      expect(getCacheMetrics()).toEqual({
        hits: 0,
        misses: 0,
        totalLookups: 0,
        hitRatePercent: null,
        redisErrors: 3,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
