import { jest } from '@jest/globals';

const executeTool = jest.fn();
const allTools = [{ functionDeclarations: [{ name: 'createTask' }] }];

jest.unstable_mockModule('../utils/tools.js', () => ({
  createTaskTool: { name: 'createTask' },
  allTools,
}));
jest.unstable_mockModule('../utils/toolExecutor.js', () => ({ executeTool }));

const { askGemini, streamGemini, getEmbedding, chatWithTools } =
  await import('../utils/geminiClient.js');

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: jest.fn().mockResolvedValue(body),
  text: jest.fn().mockResolvedValue(typeof body === 'string' ? body : JSON.stringify(body)),
});

describe('Gemini client', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = jest.fn();
    executeTool.mockReset();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('sends chat history and returns the generated text', async () => {
    global.fetch.mockResolvedValue(response({
      candidates: [{ content: { parts: [{ text: 'Hello back' }] } }],
    }));

    await expect(askGemini([{ role: 'user', content: 'Hello' }])).resolves.toBe('Hello back');
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toContain('generateContent');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body).contents).toEqual([
      { role: 'user', parts: [{ text: 'Hello' }] },
    ]);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it('surfaces provider status and malformed response errors', async () => {
    global.fetch.mockResolvedValueOnce(response('quota exceeded', 429));
    await expect(askGemini([{ role: 'user', content: 'Hi' }]))
      .rejects.toThrow('Gemini API error 429: quota exceeded');

    global.fetch.mockResolvedValueOnce(response({ candidates: [] }));
    await expect(askGemini([{ role: 'user', content: 'Hi' }]))
      .rejects.toThrow('Gemini returned no text response.');
  });

  it('converts an aborted fetch into a timeout error', async () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    global.fetch.mockRejectedValue(error);

    await expect(askGemini([{ role: 'user', content: 'Hi' }]))
      .rejects.toThrow('Gemini API request timed out');
  });

  it('parses streamed SSE chunks, including a final line without a newline', async () => {
    const encoder = new TextEncoder();
    async function* body() {
      yield encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"part ');
      yield encoder.encode('one"}]}}]}\nnot-an-event\n');
      yield encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"part two"}]}}]}');
    }
    global.fetch.mockResolvedValue({ ok: true, body: body() });
    const chunks = [];

    await streamGemini([{ role: 'user', content: 'Stream' }], chunk => chunks.push(chunk));

    expect(chunks).toEqual(['part one', 'part two']);
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('streamGenerateContent'),
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('rejects unsuccessful or missing streams', async () => {
    global.fetch.mockResolvedValueOnce(response('unavailable', 503));
    await expect(streamGemini([], jest.fn())).rejects.toThrow('Gemini API error 503');

    global.fetch.mockResolvedValueOnce({ ok: true, body: null });
    await expect(streamGemini([], jest.fn())).rejects.toThrow('No response stream received');
  });

  it('returns an embedding vector from the provider response', async () => {
    global.fetch.mockResolvedValue(response({ embedding: { values: [0.1, 0.2] } }));

    await expect(getEmbedding('vectorize this')).resolves.toEqual([0.1, 0.2]);
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({
      content: { parts: [{ text: 'vectorize this' }] },
    });
  });

  it('surfaces embedding provider errors with their status and response body', async () => {
    global.fetch.mockResolvedValue(response('quota exceeded', 429));

    await expect(getEmbedding('vectorize this'))
      .rejects.toThrow('Gemini API error 429: quota exceeded');
  });

  it('forwards tool calls to the executor and sends results back before the final answer', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    executeTool.mockResolvedValue({ success: true, taskId: 'task-1' });
    global.fetch
      .mockResolvedValueOnce(response({
        candidates: [{
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'call-1', name: 'createTask', args: { title: 'Ship' } } }],
          },
        }],
      }))
      .mockResolvedValueOnce(response({
        candidates: [{ content: { parts: [{ text: 'Task created' }] } }],
      }));

    try {
      const result = await chatWithTools([{ role: 'user', content: 'Create a task' }], 'user-1');

      expect(result.reply).toBe('Task created');
      expect(result.toolsUsed).toEqual([{
        name: 'createTask',
        args: { title: 'Ship' },
        result: { success: true, taskId: 'task-1' },
      }]);
      expect(executeTool).toHaveBeenCalledWith('createTask', { title: 'Ship' }, 'user-1');
      const nextContents = JSON.parse(global.fetch.mock.calls[1][1].body).contents;
      expect(nextContents[1]).toEqual(expect.objectContaining({ role: 'model' }));
      expect(nextContents[2].parts[0].functionResponse.response).toEqual({
        success: true,
        taskId: 'task-1',
      });
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('returns a fallback after the tool execution limit', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    executeTool.mockResolvedValue({ success: true });
    global.fetch.mockResolvedValue(response({
      candidates: [{
        content: {
          role: 'model',
          parts: [{ functionCall: { id: 'call', name: 'createTask', args: { title: 'Loop' } } }],
        },
      }],
    }));

    try {
      const result = await chatWithTools([{ role: 'user', content: 'Keep going' }], 'user-1');
      expect(result.reply).toMatch(/several steps/i);
      expect(result.toolsUsed).toHaveLength(5);
      expect(global.fetch).toHaveBeenCalledTimes(5);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
