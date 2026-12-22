import { jest } from '@jest/globals';
import { EventEmitter } from 'node:events';

class MockRedis extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
  }
}

jest.unstable_mockModule('ioredis', () => ({ default: MockRedis }));
jest.resetModules();

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';

const { default: redis } = await import('../config/redis.js');
const {
  getCacheMetrics,
  resetCacheMetrics,
} = await import('../utils/cacheMetrics.js');

describe('Redis connection error instrumentation', () => {
  beforeEach(() => {
    resetCacheMetrics();
  });

  afterAll(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('counts Redis connection errors without recording cache misses', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      redis.emit('error', new Error('connection failed'));

      expect(getCacheMetrics()).toEqual({
        hits: 0,
        misses: 0,
        totalLookups: 0,
        hitRatePercent: null,
        redisErrors: 1,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
