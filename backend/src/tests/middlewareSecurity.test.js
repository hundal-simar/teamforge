import express from 'express';
import { jest } from '@jest/globals';
import request from 'supertest';
import { chatRateLimit } from '../middlewares/chatRateLimit.js';
import { handleAIError } from '../middlewares/handleAIError.js';
import restrictTo from '../middlewares/restrictTo.js';

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'production';
const { authLimiter, apiLimiter } = await import('../middlewares/rateLimiters.js');
process.env.NODE_ENV = originalNodeEnv;

const responseStub = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

describe('Security middleware', () => {
  it('allows configured roles and rejects roles outside the allowlist', () => {
    const middleware = restrictTo('admin', 'owner');
    let nextCalls = 0;
    const allowedResponse = responseStub();

    middleware({ user: { role: 'admin' } }, allowedResponse, () => nextCalls++);
    expect(nextCalls).toBe(1);
    expect(allowedResponse.statusCode).toBe(200);

    const deniedResponse = responseStub();
    middleware({ user: { role: 'member' } }, deniedResponse, () => nextCalls++);
    expect(deniedResponse.statusCode).toBe(403);
    expect(deniedResponse.body.message).toMatch(/permission/i);
    expect(nextCalls).toBe(1);
  });

  it('limits chat requests by authenticated user and returns 429 at the configured threshold', () => {
    const req = { user: { _id: `chat-limit-${Date.now()}-${Math.random()}` } };
    const res = responseStub();
    let nextCalls = 0;

    for (let index = 0; index < 11; index++) {
      chatRateLimit(req, res, () => nextCalls++);
    }

    expect(nextCalls).toBe(10);
    expect(res.statusCode).toBe(429);
    expect(res.body.error).toMatch(/too many messages/i);
  });

  it('maps AI timeouts, rate limits and unexpected errors without exposing provider details', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const timeout = responseStub();
      handleAIError(new Error('provider request timed out'), timeout);
      expect(timeout.statusCode).toBe(504);

      const rateLimited = responseStub();
      handleAIError(new Error('provider returned 429 with private details'), rateLimited);
      expect(rateLimited.statusCode).toBe(429);
      expect(JSON.stringify(rateLimited.body)).not.toContain('private details');

      const unexpected = responseStub();
      handleAIError(new Error('database connection string leaked'), unexpected);
      expect(unexpected.statusCode).toBe(500);
      expect(JSON.stringify(unexpected.body)).not.toContain('connection string');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('enforces the production authentication rate limit after five requests', async () => {
    const app = express();
    app.get('/', authLimiter, (req, res) => res.status(204).end());

    for (let index = 0; index < 5; index++) {
      const response = await request(app).get('/');
      expect(response.status).toBe(204);
    }

    const limited = await request(app).get('/');
    expect(limited.status).toBe(429);
    expect(limited.body.message).toMatch(/too many attempts/i);
    expect(limited.headers['ratelimit-limit']).toBe('5');
  });

  it('enforces the global API request limit', async () => {
    const app = express();
    app.get('/', apiLimiter, (req, res) => res.status(204).end());

    for (let index = 0; index < 300; index++) {
      const response = await request(app).get('/');
      expect(response.status).toBe(204);
    }

    const limited = await request(app).get('/');
    expect(limited.status).toBe(429);
    expect(limited.body.message).toMatch(/too many requests/i);
    expect(limited.headers['ratelimit-limit']).toBe('300');
  });
});
