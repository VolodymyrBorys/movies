import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { AgentAnswer } from '../../core/api/api.types';
import { httpTestingProviders } from '../../core/auth/test-helpers';
import { AskPage } from './ask-page';

const URL = '/v1/agent/ask';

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

  it('sends nothing for an empty or blank question', async () => {
    await ask('   ');
    backend.expectNone(URL);
  });

  it('posts the trimmed question, shows progress, then the answer with run details', async () => {
    await ask('  Which movie is newest?  ');

    const req = backend.expectOne(URL);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ question: 'Which movie is newest?' });
    expect(root.textContent).toContain('Thinking…');
    expect(askButton().disabled).toBe(true);

    req.flush({ data: answer() });
    await settle();

    expect(root.querySelector('blockquote')?.textContent).toContain('The newest movie is Arrival.');
    expect(root.textContent).toContain('qwen3:8b');
    expect(root.textContent).toContain('23.5 s');
    expect(root.textContent).toContain('listMovies (ok)');
    expect(askButton().disabled).toBe(false);
  });

  it('renders model output as text, never as HTML', async () => {
    await ask('x');
    backend.expectOne(URL).flush({ data: answer({ answer: '<img src=x onerror=alert(1)>' }) });
    await settle();

    expect(root.querySelector('blockquote img')).toBeNull();
    expect(root.querySelector('blockquote')?.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('explains a run that stopped on a limit (200 without an answer)', async () => {
    await ask('x');
    backend
      .expectOne(URL)
      .flush({ data: answer({ answer: null, stopReason: 'max_steps', toolCalls: [] }) });
    await settle();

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

  it('AGENT_BUSY: tells the user to wait and blocks the button for Retry-After', async () => {
    await ask('x');
    backend
      .expectOne(URL)
      .flush(
        { error: { code: 'AGENT_BUSY', message: 'Agent is busy, retry later' } },
        { status: 503, statusText: 'Service Unavailable', headers: { 'Retry-After': '15' } },
      );
    await settle();

    expect(root.querySelector('[role=alert]')?.textContent).toContain('Try again in 15 s');
    expect(askButton().disabled).toBe(true);
  });

  it('maps an unavailable model to a hint about Ollama', async () => {
    await ask('x');
    backend
      .expectOne(URL)
      .flush(
        { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Upstream dependency unavailable' } },
        { status: 503, statusText: 'Service Unavailable' },
      );
    await settle();

    expect(root.querySelector('[role=alert]')?.textContent).toContain('Ollama');
  });
});
