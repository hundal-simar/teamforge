import Redis from 'ioredis';
import { recordRedisError } from '../utils/cacheMetrics.js';

let redis=null;

if(process.env.NODE_ENV!=='test'){
 redis = new Redis(process.env.REDIS_URL);


redis.on('error', (err) => {
  recordRedisError();
  console.error('Redis connection error:', err);
});
redis.on('connect', () => console.log('Redis connected'));
}

export default redis;