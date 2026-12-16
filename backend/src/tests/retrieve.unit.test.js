import { jest } from '@jest/globals';

const aggregate = jest.fn();
const getEmbedding = jest.fn();

jest.unstable_mockModule('../models/KnowledgeChunk.js', () => ({
  default: { aggregate },
}));
jest.unstable_mockModule('../utils/geminiClient.js', () => ({
  askGemini: jest.fn(),
  streamGemini: jest.fn(),
  getEmbedding,
  chatWithTools: jest.fn(),
}));

const { retrieveRelevantChunks } = await import('../utils/retrieve.js');

describe('retrieveRelevantChunks', () => {
  beforeEach(() => {
    aggregate.mockReset();
    getEmbedding.mockReset();
  });

  it('embeds the query and runs a vector search with configured defaults', async () => {
    const chunks = [{ text: 'Relevant', sourceRef: 'guide.md', score: 0.8 }];
    getEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
    aggregate.mockResolvedValue(chunks);

    await expect(retrieveRelevantChunks('find guidance')).resolves.toBe(chunks);
    expect(getEmbedding).toHaveBeenCalledWith('find guidance');
    expect(aggregate).toHaveBeenCalledWith([
      {
        $vectorSearch: {
          index: 'vector_index',
          path: 'embedding',
          queryVector: [0.1, 0.2, 0.3],
          numCandidates: 100,
          limit: 6,
        },
      },
      {
        $project: {
          text: 1,
          sourceRef: 1,
          score: { $meta: 'vectorSearchScore' },
        },
      },
    ]);
  });

  it('honors an explicit result limit and propagates embedding or database failures', async () => {
    getEmbedding.mockResolvedValue([1]);
    aggregate.mockResolvedValue([]);
    await expect(retrieveRelevantChunks('query', 2)).resolves.toEqual([]);
    expect(aggregate.mock.calls[0][0][0].$vectorSearch.limit).toBe(2);

    getEmbedding.mockRejectedValueOnce(new Error('embedding failed'));
    await expect(retrieveRelevantChunks('query')).rejects.toThrow('embedding failed');

    getEmbedding.mockResolvedValue([1]);
    aggregate.mockRejectedValueOnce(new Error('vector index unavailable'));
    await expect(retrieveRelevantChunks('query')).rejects.toThrow('vector index unavailable');
  });
});
