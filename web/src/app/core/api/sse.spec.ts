import { SseParser } from './sse';

describe('SseParser', () => {
  it('returns complete frames and buffers a frame cut by the network', () => {
    const parser = new SseParser();
    expect(parser.push('event: delta\ndata: {"text":"He')).toEqual([]);
    expect(parser.push('llo"}\n\nevent: step\ndata: {"step":2}\n\n')).toEqual([
      { event: 'delta', data: '{"text":"Hello"}' },
      { event: 'step', data: '{"step":2}' },
    ]);
  });

  it('skips comments (heartbeats) and frames without data; defaults the event name', () => {
    const parser = new SseParser();
    expect(parser.push(': ping\n\nevent: x\n\ndata: plain\n\n')).toEqual([
      { event: 'message', data: 'plain' },
    ]);
  });

  it('joins multi-line data and accepts CRLF line endings', () => {
    const parser = new SseParser();
    expect(parser.push('event: e\r\ndata: a\r\ndata: b\r\n\r\n')).toEqual([
      { event: 'e', data: 'a\nb' },
    ]);
  });
});
