export const isDevelopmentBenchmarkRequest = (req) =>
  process.env.NODE_ENV === 'development' &&
  req.get('x-teamforge-benchmark') === '1';

export const isDevelopmentCacheBypass = (req) =>
  isDevelopmentBenchmarkRequest(req) &&
  req.get('x-teamforge-cache-bypass') === '1';
