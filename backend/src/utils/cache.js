import redis from '../config/redis.js';
import { recordCacheHit, recordCacheMiss, recordRedisError } from './cacheMetrics.js';

const DEFAULT_TTL = 60 * 5;

export const cacheGet = async (key) => {
  if (!redis) {
    recordCacheMiss();
    return null;
  }

  let value;
  try {
    value = await redis.get(key);
  } catch (err) {
    recordCacheMiss();
    recordRedisError();
    console.error('Cache get error:', err);
    return null;
  }

  if (!value) {
    recordCacheMiss();
    return null;
  }

  try {
    const parsed = JSON.parse(value);
    if (parsed) recordCacheHit();
    else recordCacheMiss();
    return parsed;
  } catch (err) {
    recordCacheMiss();
    console.error('Cache get error:', err);
    return null;
  }
};

export const cacheSet = async (key, value, ttl = DEFAULT_TTL) => {
  if (!redis) return;

  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch (err) {
    console.error('Cache set error:', err);
    return;
  }

  try {
    await redis.set(key, serialized, 'EX', ttl);
  } catch (err) {
    recordRedisError();
    console.error('Cache set error:', err);
  }
};

export const cacheDel = async (key) => {
  if (!redis) return;

  try {
    await redis.del(key);
  } catch (err) {
    recordRedisError();
    console.error('Cache del error:', err);
  }
};

export const boardCacheKey = (projectId) => `board:${projectId}`;