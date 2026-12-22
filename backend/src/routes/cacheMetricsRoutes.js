import express from 'express';
import { getCacheMetrics, resetCacheMetrics } from '../utils/cacheMetrics.js';

const router = express.Router();

router.use((req, res, next) => {
  if (process.env.NODE_ENV !== 'development') {
    return res.status(404).json({ message: 'Not found' });
  }
  next();
});

router.get('/', (req, res) => {
  res.status(200).json(getCacheMetrics());
});

router.post('/reset', (req, res) => {
  resetCacheMetrics();
  res.status(200).json(getCacheMetrics());
});

export default router;
