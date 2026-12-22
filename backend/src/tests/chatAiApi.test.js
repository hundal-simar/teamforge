import { jest } from '@jest/globals';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

const askGemini = jest.fn();
const streamGemini = jest.fn();
const chatWithTools = jest.fn();
const retrieveAndAnswer = jest.fn();
const cachedRetrieveAndAnswer = jest.fn();

jest.unstable_mockModule('../utils/geminiClient.js', () => ({
  askGemini,
  streamGemini,
  chatWithTools,
  getEmbedding: jest.fn(),
}));
jest.unstable_mockModule('../utils/rag.js', () => ({ retrieveAndAnswer }));
jest.unstable_mockModule('../utils/ragCache.js', () => ({ cachedRetrieveAndAnswer }));

const { default: authRoutes } = await import('../routes/authRoutes.js');
const { default: chatRoutes } = await import('../routes/chatRoutes.js');
const { default: testApp } = await import('./helpers/testApp.js');
const { registerAndLogin } = await import('./helpers/createTestUser.js');
const { default: Conversation } = await import('../models/Conversation.js');

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/auth', authRoutes);
app.use('/api/chat', chatRoutes);

beforeEach(() => {
  askGemini.mockReset();
  streamGemini.mockReset();
  chatWithTools.mockReset();
  retrieveAndAnswer.mockReset();
  cachedRetrieveAndAnswer.mockReset();
});

const silenceConsoleError = () =>
  jest.spyOn(console, 'error').mockImplementation(() => {});

describe('AI chat API', () => {
  it('creates a conversation, sends history to Gemini and persists both messages', async () => {
    const { cookie, userData } = await registerAndLogin();
    askGemini.mockResolvedValue('First answer');

    const res = await request(app)
      .post('/api/chat')
      .set('Cookie', cookie)
      .send({ message: 'Hello assistant' });

    expect(res.status).toBe(200);
    expect(res.body.reply).toBe('First answer');
    const conversation = await Conversation.findById(res.body.conversationId);
    const user = await (await import('../models/User.js')).default.findOne({ email: userData.email });
    expect(conversation.userId.toString()).toBe(user._id.toString());
    expect(conversation.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'user', content: 'Hello assistant' },
      { role: 'model', content: 'First answer' },
    ]);
    expect(askGemini).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'Hello assistant' }),
      ])
    );
  });

  it('loads prior conversation history for the owning user and persists the next exchange', async () => {
    const { cookie } = await registerAndLogin();
    askGemini.mockResolvedValue('Follow-up answer');

    const first = await request(app)
      .post('/api/chat')
      .set('Cookie', cookie)
      .send({ message: 'First message' });
    const second = await request(app)
      .post(`/api/chat/${first.body.conversationId}`)
      .set('Cookie', cookie)
      .send({ message: 'Follow-up question' });

    expect(second.status).toBe(200);
    expect(askGemini).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ content: 'First message' }),
        expect.objectContaining({ content: 'Follow-up question' }),
      ])
    );
    const conversation = await Conversation.findById(first.body.conversationId);
    expect(conversation.messages.map(({ content }) => content)).toEqual([
      'First message',
      'Follow-up answer',
      'Follow-up question',
      'Follow-up answer',
    ]);
  });

  it('does not expose or reuse another user’s conversation through either conversation endpoint', async () => {
    const { cookie: ownerCookie } = await registerAndLogin();
    const { cookie: outsiderCookie } = await registerAndLogin();
    askGemini.mockResolvedValue('Private reply');

    const created = await request(app)
      .post('/api/chat')
      .set('Cookie', ownerCookie)
      .send({ message: 'Private history' });
    const conversationId = created.body.conversationId;

    const pathConversation = await request(app)
      .post(`/api/chat/${conversationId}`)
      .set('Cookie', outsiderCookie)
      .send({ message: 'Try to access history' });
    const bodyConversation = await request(app)
      .post('/api/chat/assistant')
      .set('Cookie', outsiderCookie)
      .send({ message: 'Try assistant access', conversationId });

    expect(pathConversation.status).toBe(404);
    expect(bodyConversation.status).toBe(404);
    expect(await Conversation.countDocuments()).toBe(1);
    expect((await Conversation.findById(conversationId)).messages.map(({ content }) => content))
      .toEqual(['Private history', 'Private reply']);
  });

  it('streams text chunks and terminates the event stream', async () => {
    const { cookie } = await registerAndLogin();
    streamGemini.mockImplementation(async (_history, onChunk) => {
      onChunk('part one');
      onChunk('part two');
    });

    const res = await request(app)
      .post('/api/chat/stream')
      .set('Cookie', cookie)
      .send({ message: 'Stream this' });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.text).toContain('data: {"text":"part one"}');
    expect(res.text).toContain('data: {"text":"part two"}');
    expect(res.text).toContain('data: [DONE]');
    expect(streamGemini).toHaveBeenCalledWith(
      [{ role: 'user', content: 'Stream this' }],
      expect.any(Function)
    );
  });

  it('delegates documentation questions through the answer cache and retrieval callback', async () => {
    const { cookie } = await registerAndLogin();
    cachedRetrieveAndAnswer.mockResolvedValue({
      answer: 'From docs',
      sources: ['guide.md'],
      cached: false,
    });

    const res = await request(app)
      .post('/api/chat/ask-docs')
      .set('Cookie', cookie)
      .send({ question: 'Where are tasks stored?' });

    expect(res.status).toBe(200);
    expect(res.body.answer).toBe('From docs');
    expect(cachedRetrieveAndAnswer).toHaveBeenCalledWith(
      'Where are tasks stored?',
      retrieveAndAnswer
    );
  });

  it('bypasses the documentation answer cache only when requested in development', async () => {
    const { cookie } = await registerAndLogin();
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    retrieveAndAnswer.mockResolvedValue({
      answer: 'Freshly retrieved answer',
      sources: ['guide.md'],
    });

    try {
      const res = await request(app)
        .post('/api/chat/ask-docs')
        .set('Cookie', cookie)
        .set('x-teamforge-benchmark', '1')
        .set('x-teamforge-cache-bypass', '1')
        .send({ question: 'Where are tasks stored?' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        answer: 'Freshly retrieved answer',
        sources: ['guide.md'],
        cached: false,
      });
      expect(retrieveAndAnswer).toHaveBeenCalledWith('Where are tasks stored?');
      expect(cachedRetrieveAndAnswer).not.toHaveBeenCalled();
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('uses deterministic documentation data for explicitly marked development benchmarks', async () => {
    const { cookie } = await registerAndLogin();
    const originalNodeEnv = process.env.NODE_ENV;
    const originalBenchmarkMode = process.env.TEAMFORGE_BENCHMARK_DETERMINISTIC_QA;
    process.env.NODE_ENV = 'development';
    process.env.TEAMFORGE_BENCHMARK_DETERMINISTIC_QA = '1';
    cachedRetrieveAndAnswer.mockImplementation(async (question, retrieve) => ({
      ...(await retrieve(question)),
      cached: false,
    }));

    try {
      const res = await request(app)
        .post('/api/chat/ask-docs')
        .set('Cookie', cookie)
        .set('x-teamforge-benchmark', '1')
        .send({ question: 'Stable benchmark question' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        answer: 'Deterministic TeamForge benchmark response.',
        sources: ['benchmark-fixture'],
        retrievedScores: [1],
        skippedLLMCall: true,
        cached: false,
      });
      expect(retrieveAndAnswer).not.toHaveBeenCalled();
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalBenchmarkMode === undefined) delete process.env.TEAMFORGE_BENCHMARK_DETERMINISTIC_QA;
      else process.env.TEAMFORGE_BENCHMARK_DETERMINISTIC_QA = originalBenchmarkMode;
    }
  });

  it('persists tool-assisted conversation messages and returns tools used', async () => {
    const { cookie } = await registerAndLogin();
    chatWithTools.mockResolvedValue({
      reply: 'Task created',
      toolsUsed: [{ name: 'createTask', result: { success: true } }],
    });

    const res = await request(app)
      .post('/api/chat/assistant')
      .set('Cookie', cookie)
      .send({ message: 'Create a task' });

    expect(res.status).toBe(200);
    expect(res.body.reply).toBe('Task created');
    expect(res.body.toolsUsed).toEqual([{ name: 'createTask', result: { success: true } }]);
    const conversation = await Conversation.findById(res.body.conversationId);
    expect(conversation.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'user', content: 'Create a task' },
      { role: 'model', content: 'Task created' },
    ]);
  });

  it('returns 429 when Gemini reports a rate-limit error and 500 for other provider failures', async () => {
    const { cookie } = await registerAndLogin();
    const errorSpy = silenceConsoleError();
    try {
      askGemini.mockRejectedValueOnce(new Error('Gemini API error 429: limited'));
      const limited = await request(app)
        .post('/api/chat')
        .set('Cookie', cookie)
        .send({ message: 'Limited request' });
      expect(limited.status).toBe(429);

      askGemini.mockRejectedValueOnce(new Error('Gemini unavailable'));
      const failed = await request(app)
        .post('/api/chat')
        .set('Cookie', cookie)
        .send({ message: 'Failing request' });
      expect(failed.status).toBe(500);
      expect(failed.body.error).toMatch(/busy/i);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('rejects empty message and question payloads without calling external AI services', async () => {
    const { cookie } = await registerAndLogin();
    const errorSpy = silenceConsoleError();
    try {
      const emptyChat = await request(app)
        .post('/api/chat')
        .set('Cookie', cookie)
        .send({ message: '   ' });
      const missingChat = await request(app)
        .post('/api/chat')
        .set('Cookie', cookie)
        .send({});
      const missingQuestion = await request(app)
        .post('/api/chat/ask-docs')
        .set('Cookie', cookie)
        .send({});

      expect(emptyChat.status).toBe(400);
      expect(missingChat.status).toBe(400);
      expect(missingQuestion.status).toBe(400);
      expect(askGemini).not.toHaveBeenCalled();
      expect(cachedRetrieveAndAnswer).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
