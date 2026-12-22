import express from 'express';
import request from 'supertest';
import cacheMetricsRoutes from '../routes/cacheMetricsRoutes.js';
import {
  recordCacheHit,
  recordCacheMiss,
  recordRedisError,
  resetCacheMetrics,
} from '../utils/cacheMetrics.js';

const app = express();
app.use('/api/metrics/cache', cacheMetricsRoutes);

describe('cache metrics endpoint', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.NODE_ENV = 'development';
    resetCacheMetrics();
  });

  afterAll(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it('exposes aggregate hit, miss, hit-rate, and Redis error counters', async () => {
    recordCacheHit();
    recordCacheHit();
    recordCacheMiss();
    recordRedisError();

    const response = await request(app).get('/api/metrics/cache');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      hits: 2,
      misses: 1,
      totalLookups: 3,
      hitRatePercent: 66.67,
      redisErrors: 1,
    });
  });

  it('resets counters through the development endpoint', async () => {
    recordCacheHit();
    recordCacheMiss();
    recordRedisError();

    const response = await request(app).post('/api/metrics/cache/reset');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      hits: 0,
      misses: 0,
      totalLookups: 0,
      hitRatePercent: null,
      redisErrors: 0,
    });
  });

  it('does not calculate a hit rate before any cache lookups', async () => {
    const response = await request(app).get('/api/metrics/cache');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      hits: 0,
      misses: 0,
      totalLookups: 0,
      hitRatePercent: null,
      redisErrors: 0,
    });
  });

  it('does not expose metrics outside development', async () => {
    process.env.NODE_ENV = 'production';

    const response = await request(app).get('/api/metrics/cache');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ message: 'Not found' });
  });
});
