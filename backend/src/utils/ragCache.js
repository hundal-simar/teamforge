import crypto from "crypto";
import redis from "../config/redis.js";
import { retrieveAndAnswer } from "./rag.js"; 
import { AI_CONFIG } from "../config/aiConfig.js";      
import { recordCacheHit, recordCacheMiss, recordRedisError } from "./cacheMetrics.js";

const CACHE_TTL_SECONDS = AI_CONFIG.cache.ttlSeconds;

function buildCacheKey(question) {
  const normalized = question.trim().toLowerCase().replace(/\s+/g, " ");
  const hash = crypto.createHash("sha256").update(normalized).digest("hex");
  return `rag:answer:${hash}`;
}

export async function cachedRetrieveAndAnswer(question, retrieveAndAnswer) {
  const key = buildCacheKey(question);
  const start = Date.now();
  let canWriteCache = Boolean(redis);

  if (redis) {
    let cached;
    try {
      cached = await redis.get(key);
    } catch (err) {
      recordCacheMiss();
      recordRedisError();
      console.error('RAG cache read error:', err);
      canWriteCache = false;
    }

    if (cached) {
      try {
        const result = JSON.parse(cached);
        recordCacheHit();
        console.log(`[cache HIT] ${Date.now() - start}ms`);
        return { ...result, cached: true };
      } catch (err) {
        recordCacheMiss();
        console.error('RAG cache read error:', err);
        canWriteCache = false;
      }
    } else if (canWriteCache) {
      recordCacheMiss();
    }
  } else {
    recordCacheMiss();
  }

  const result = await retrieveAndAnswer(question);
  console.log(`[cache MISS] ${Date.now() - start}ms`);

  if (canWriteCache) {
    let serialized;
    let canAttemptWrite = false;
    try {
      serialized = JSON.stringify(result);
      canAttemptWrite = true;
    } catch (err) {
      console.error('RAG cache write error:', err);
    }

    if (canAttemptWrite) {
      try {
        await redis.setEx(key, CACHE_TTL_SECONDS, serialized);
      } catch (err) {
        recordRedisError();
        console.error('RAG cache write error:', err);
      }
    }
  }

  return { ...result, cached: false };
}