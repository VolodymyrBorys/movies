/** One Server-Sent Events frame (https://html.spec.whatwg.org/#event-stream-interpretation). */
export interface SseFrame {
  /** `message` when the frame has no `event:` line. */
  event: string;
  /** `data:` lines joined with "\n". */
  data: string;
  /** The frame's `id:` (live review text: the Redis stream id, sent back as Last-Event-ID). */
  id?: string;
}

/**
 * Incremental SSE parser: feed it text as it arrives, get back the frames that are complete.
 * A frame ends with a blank line; a frame cut by the network stays buffered until the rest
 * arrives. Comment lines (`: ping`) and frames without data are skipped.
 *
 * Simplified for our own server: `id:` is returned per frame (the caller tracks the last one and
 * reconnects itself), `retry:` is ignored, field names without the optional value-less form.
 */
export class SseParser {
  private buffer = '';

  push(text: string): SseFrame[] {
    this.buffer += text.replace(/\r\n?/g, '\n');
    const blocks = this.buffer.split('\n\n');
    // The last element is an incomplete frame (or '' after a terminator): keep it.
    this.buffer = blocks.pop() ?? '';
    return blocks.map(parseBlock).filter((frame): frame is SseFrame => frame !== null);
  }
}

function parseBlock(block: string): SseFrame | null {
  let event = 'message';
  let id: string | undefined;
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    // One optional space after the colon belongs to the syntax, not to the value.
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    else if (field === 'id') id = value;
  }
  if (data.length === 0) return null;
  return id === undefined ? { event, data: data.join('\n') } : { event, data: data.join('\n'), id };
}
