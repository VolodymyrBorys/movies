import { HttpEventType } from '@angular/common/http';
import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { AgentAnswer } from '../../core/api/api.types';
import { httpTestingProviders } from '../../core/auth/test-helpers';
import { AskPage } from './ask-page';

const URL = '/v1/agent/ask/stream';

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const answer = (over: Partial<AgentAnswer> = {}): AgentAnswer => ({
  answer: 'The newest movie is Arrival.',
  stopReason: 'answered',
  model: 'qwen3:8b',
  steps: 2,
  toolCalls: [{ tool: 'listMovies', outcome: 'ok' }],
  usage: { inputTokens: 900, outputTokens: 120 },
  durationMs: 23_456,
  ...over,
});

describe('AskPage', () => {
  let fixture: ComponentFixture<AskPage>;
  let backend: HttpTestingController;
  let root: HTMLElement;

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function ask(question: string): Promise<void> {
    const textarea = root.querySelector<HTMLTextAreaElement>('#question');
    if (!textarea) throw new Error('#question missing');
    textarea.value = question;
    textarea.dispatchEvent(new Event('input'));
    root.querySelector('form')?.dispatchEvent(new Event('submit'));
    await settle();
  }

  /** Delivers the body received so far (cumulative, like the real progress events). */
  async function progress(req: TestRequest, partialText: string): Promise<void> {
    req.event({ type: HttpEventType.DownloadProgress, loaded: partialText.length, partialText });
    await settle();
  }

  /** Ends the stream: everything sent so far plus a done event. */
  async function finish(req: TestRequest, result: AgentAnswer, before = ''): Promise<void> {
    req.flush(before + frame('done', result));
    await settle();
  }

  function askButton(): HTMLButtonElement {
    const el = root.querySelector<HTMLButtonElement>('button[type=submit]');
    if (!el) throw new Error('submit button missing');
    return el;
  }

  beforeEach(async () => {
    TestBed.configureTestingModule({ providers: [...httpTestingProviders()] });
    backend = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(AskPage);
    root = fixture.nativeElement as HTMLElement;
    await settle();
  });

  afterEach(() => backend.verify());

  it('"Thorough answer" (unchecked by default) adds think: true to the request', async () => {
    const checkbox = root.querySelector<HTMLInputElement>('input[type=checkbox]');
    expect(checkbox?.checked).toBe(false);

    await ask('fast');
    const fast = backend.expectOne(URL);
    expect(fast.request.body).toEqual({ question: 'fast' });
    await finish(fast, answer());

    checkbox!.click();
    await ask('careful');
    const careful = backend.expectOne(URL);
    expect(careful.request.body).toEqual({ question: 'careful', think: true });
    await finish(careful, answer());
  });

  it('sends nothing for an empty or blank question', async () => {
    await ask('   ');
    backend.expectNone(URL);
  });

  it('streams: tool activity, then the growing draft, then the final answer with details', async () => {
    await ask('  Which movie is newest?  ');

    const req = backend.expectOne(URL);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ question: 'Which movie is newest?' });
    expect(root.textContent).toContain('Thinking…');
    expect(askButton().disabled).toBe(true);

    const withTool = frame('step', { step: 1 }) + frame('tool', { tool: 'listMovies' });
    await progress(req, withTool);
    expect(root.textContent).toContain('Listing movies…');

    const drafting =
      withTool + frame('step', { step: 2 }) + frame('delta', { text: 'The newest ' });
    await progress(req, drafting);
    expect(root.textContent).toContain('Writing…');
    expect(root.querySelector('blockquote')?.textContent).toContain('The newest');

    await finish(req, answer(), drafting + frame('delta', { text: 'movie is Arrival.' }));

    expect(root.querySelector('blockquote')?.textContent).toContain('The newest movie is Arrival.');
    expect(root.textContent).toContain('qwen3:8b');
    expect(root.textContent).toContain('23.5 s');
    expect(root.textContent).toContain('listMovies (ok)');
    expect(askButton().disabled).toBe(false);
  });

  it('the final answer replaces the draft (done is authoritative)', async () => {
    await ask('x');
    const req = backend.expectOne(URL);
    const drafting = frame('step', { step: 1 }) + frame('delta', { text: 'draft text' });
    await progress(req, drafting);

    await finish(req, answer({ answer: 'Final text.' }), drafting);

    expect(root.querySelectorAll('blockquote')).toHaveLength(1);
    expect(root.querySelector('blockquote')?.textContent?.trim()).toBe('Final text.');
  });

  it('a retry (new step) drops the streamed draft', async () => {
    await ask('x');
    const req = backend.expectOne(URL);
    const first = frame('step', { step: 1 }) + frame('delta', { text: 'abandoned attempt' });
    await progress(req, first);
    expect(root.textContent).toContain('abandoned attempt');

    await progress(req, first + frame('step', { step: 1 }));
    expect(root.textContent).not.toContain('abandoned attempt');

    await finish(req, answer(), first + frame('step', { step: 1 }));
  });

  it('renders model output as text, never as HTML (draft and answer)', async () => {
    await ask('x');
    const req = backend.expectOne(URL);
    const evil = '<img src=x onerror=alert(1)>';
    const drafting = frame('step', { step: 1 }) + frame('delta', { text: evil });
    await progress(req, drafting);
    expect(root.querySelector('blockquote img')).toBeNull();

    await finish(req, answer({ answer: evil }), drafting);
    expect(root.querySelector('blockquote img')).toBeNull();
    expect(root.querySelector('blockquote')?.textContent).toContain(evil);
  });

  it('explains a run that stopped on a limit (done without an answer)', async () => {
    await ask('x');
    await finish(
      backend.expectOne(URL),
      answer({ answer: null, stopReason: 'max_steps', toolCalls: [] }),
    );

    expect(root.querySelector('blockquote')).toBeNull();
    expect(root.textContent).toContain('used all its steps');
    expect(root.textContent).toContain('none');
  });

  it('cancel aborts the HTTP request (the server then stops the run)', async () => {
    await ask('x');
    const req = backend.expectOne(URL);

    const cancel = [...root.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Cancel',
    );
    cancel?.click();
    await settle();

    expect(req.cancelled).toBe(true);
    expect(root.textContent).toContain('Cancelled.');
  });

  it('AGENT_BUSY before the stream: tells the user to wait and blocks the button', async () => {
    await ask('x');
    backend
      .expectOne(URL)
      .flush(
        JSON.stringify({ error: { code: 'AGENT_BUSY', message: 'Agent is busy, retry later' } }),
        { status: 503, statusText: 'Service Unavailable', headers: { 'Retry-After': '15' } },
      );
    await settle();

    expect(root.querySelector('[role=alert]')?.textContent).toContain('Try again in 15 s');
    expect(askButton().disabled).toBe(true);
  });

  it('an error event after the stream started: unavailable model → hint about Ollama', async () => {
    await ask('x');
    backend.expectOne(URL).flush(
      frame('step', { step: 1 }) +
        frame('error', {
          code: 'DEPENDENCY_UNAVAILABLE',
          message: 'Upstream dependency unavailable',
        }),
    );
    await settle();

    expect(root.querySelector('[role=alert]')?.textContent).toContain('Ollama');
    expect(askButton().disabled).toBe(false);
  });
});
