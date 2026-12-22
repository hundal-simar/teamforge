let hits = 0;
let misses = 0;
let redisErrors = 0;

export const recordCacheHit = () => {
  hits += 1;
};

export const recordCacheMiss = () => {
  misses += 1;
};

export const recordRedisError = () => {
  redisErrors += 1;
};

export const getCacheMetrics = () => {
  const totalLookups = hits + misses;

  return {
    hits,
    misses,
    totalLookups,
    hitRatePercent: totalLookups === 0
      ? null
      : Number(((hits / totalLookups) * 100).toFixed(2)),
    redisErrors,
  };
};

export const resetCacheMetrics = () => {
  hits = 0;
  misses = 0;
  redisErrors = 0;
};
