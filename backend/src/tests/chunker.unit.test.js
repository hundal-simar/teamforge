import { chunkText } from '../utils/chunker.js';

describe('chunkText', () => {
  it('returns no chunks for empty or whitespace-only input', () => {
    expect(chunkText('')).toEqual([]);
    expect(chunkText(' \n\n  \n')).toEqual([]);
  });

  it('joins paragraphs when their combined text fits the maximum size', () => {
    expect(chunkText('First paragraph\n\nSecond paragraph', 40, 4))
      .toEqual(['First paragraph\n\nSecond paragraph']);
  });

  it('starts a new chunk when adding the next paragraph exceeds the maximum', () => {
    expect(chunkText('abc\n\ndefg', 6, 1)).toEqual(['abc', 'defg']);
  });

  it('hard-splits long paragraphs using the requested overlap', () => {
    expect(chunkText('abcdefghij', 5, 1)).toEqual(['abcde', 'efghi', 'ij']);
  });

  it('flushes existing paragraphs before hard-splitting an oversized paragraph', () => {
    expect(chunkText('first\n\nabcdefghij', 5, 1)).toEqual([
      'first',
      'abcde',
      'efghi',
      'ij',
    ]);
  });

  it('trims paragraphs and discards blank paragraphs', () => {
    expect(chunkText('  alpha  \n\n \n\n  beta  ', 30, 2)).toEqual([
      'alpha\n\nbeta',
    ]);
  });

  it('rejects invalid chunk sizes and overlaps instead of entering a non-advancing split loop', () => {
    expect(() => chunkText('content', 0, 0)).toThrow(RangeError);
    expect(() => chunkText('content', 5, 5)).toThrow(RangeError);
    expect(() => chunkText('content', 5, -1)).toThrow(RangeError);
    expect(() => chunkText('content', 5.5, 1)).toThrow(RangeError);
  });
});
