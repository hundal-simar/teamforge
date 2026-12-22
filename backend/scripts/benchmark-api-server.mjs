import http from 'node:http';
import mongoose from 'mongoose';
import app from '../app.js';
import redis from '../src/config/redis.js';

const port = Number(process.env.PORT);
const server = http.createServer(app);

server.listen(port, '127.0.0.1', () => {
  console.log(`Benchmark API server running on port ${port}`);
});

async function shutdown() {
  server.close(async () => {
    if (redis) {
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    }
    await mongoose.disconnect();
  });
  server.closeAllConnections();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
