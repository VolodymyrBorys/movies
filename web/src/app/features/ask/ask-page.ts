import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import type { Subscription } from 'rxjs';
import { AgentApi, type AgentStreamEvent } from '../../core/api/agent-api';
import { ApiError } from '../../core/api/api-error';
import {
  MAX_AGENT_QUESTION_LENGTH,
  type AgentAnswer,
  type AgentToolName,
} from '../../core/api/api.types';

type AskState =
  | { kind: 'idle' }
  | { kind: 'asking'; startedAt: number; draft: string; activity: string }
  | { kind: 'answered'; question: string; result: AgentAnswer }
  | { kind: 'cancelled' }
  | { kind: 'error'; message: string };

/** Why a run ended without an answer (200 with `answer: null`). */
const STOP_REASON_TEXT: Record<Exclude<AgentAnswer['stopReason'], 'answered'>, string> = {
  max_steps: 'The agent used all its steps without reaching an answer.',
  budget: 'The agent ran out of its token budget before answering.',
  context_exhausted: "The conversation no longer fits the model's context window.",
};

const TOOL_ACTIVITY: Record<AgentToolName, string> = {
  searchKnowledgeBase: 'Searching the knowledge base…',
  listMovies: 'Listing movies…',
  getMovie: 'Reading a movie…',
  unknown: 'Using a tool…',
};

/**
 * Ask the movies agent (`POST /v1/agent/ask/stream`): one question → one run on local Ollama
 * (qwen3:8b) with read-only tools. While the agent thinks or calls tools the page shows what it
 * is doing; the answer then appears as it is generated. The final `done` text replaces the
 * draft (a retry or a tool-calling turn may have discarded streamed text). Cancel / leaving the
 * page aborts the request, and the API stops the run.
 */
@Component({
  selector: 'app-ask-page',
  imports: [ReactiveFormsModule],
  templateUrl: './ask-page.html',
})
export class AskPage {
  private readonly api = inject(AgentApi);

  protected readonly maxLength = MAX_AGENT_QUESTION_LENGTH;
  protected readonly form = inject(NonNullableFormBuilder).group({
    question: ['', [Validators.required, Validators.maxLength(MAX_AGENT_QUESTION_LENGTH)]],
    /** Off by default: thinking delays the first word by ~15 s on the local model. */
    thorough: [false],
  });

  protected readonly state = signal<AskState>({ kind: 'idle' });
  protected readonly elapsedSeconds = signal(0);
  /** 429 / AGENT_BUSY: asking again before Retry-After would only be rejected. */
  protected readonly throttled = signal(false);
  protected readonly asking = computed(() => this.state().kind === 'asking');

  private request: Subscription | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private throttleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      // Leaving the page cancels the run: nobody would see its answer.
      this.request?.unsubscribe();
      this.stopTicker();
      clearTimeout(this.throttleTimer);
    });
  }

  protected submit(): void {
    const question = this.form.controls.question.value.trim();
    if (question === '' || this.form.invalid || this.asking() || this.throttled()) {
      this.form.markAllAsTouched();
      return;
    }

    const startedAt = Date.now();
    this.state.set({ kind: 'asking', startedAt, draft: '', activity: 'Thinking…' });
    this.startTicker(startedAt);
    const think = this.form.controls.thorough.value;
    this.request = this.api.askStream(question, think ? { think: true } : {}).subscribe({
      next: (event) => this.apply(question, event),
      error: (error: unknown) => {
        this.stopTicker();
        this.state.set({ kind: 'error', message: this.describe(error) });
      },
    });
  }

  private apply(question: string, event: AgentStreamEvent): void {
    if (event.type === 'done') {
      this.stopTicker();
      this.state.set({ kind: 'answered', question, result: event.result });
      return;
    }
    const current = this.state();
    if (current.kind !== 'asking') return;
    switch (event.type) {
      case 'step':
        this.state.set({ ...current, draft: '', activity: 'Thinking…' });
        return;
      case 'tool':
        this.state.set({
          ...current,
          activity: TOOL_ACTIVITY[event.tool] ?? TOOL_ACTIVITY.unknown,
        });
        return;
      case 'delta':
        this.state.set({ ...current, draft: current.draft + event.text, activity: 'Writing…' });
        return;
    }
  }

  /** Aborts the HTTP request; the server sees the disconnect and stops the agent loop. */
  protected cancel(): void {
    if (!this.asking()) return;
    this.request?.unsubscribe();
    this.stopTicker();
    this.state.set({ kind: 'cancelled' });
  }

  protected stopReasonText(result: AgentAnswer): string | null {
    return result.stopReason === 'answered' ? null : STOP_REASON_TEXT[result.stopReason];
  }

  protected seconds(ms: number): string {
    return (ms / 1000).toFixed(1);
  }

  private startTicker(startedAt: number): void {
    this.stopTicker();
    this.elapsedSeconds.set(0);
    this.ticker = setInterval(
      () => this.elapsedSeconds.set(Math.floor((Date.now() - startedAt) / 1000)),
      1000,
    );
  }

  private stopTicker(): void {
    clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private describe(error: unknown): string {
    if (!(error instanceof ApiError)) return 'The question could not be sent.';
    switch (error.code) {
      case 'RATE_LIMITED':
        return `Too many questions. Try again in ${this.throttle(error.retryAfterSeconds ?? 60)} s.`;
      case 'AGENT_BUSY':
        return `The agent is answering another question. Try again in ${this.throttle(error.retryAfterSeconds ?? 15)} s.`;
      case 'DEADLINE_EXCEEDED':
        return 'The agent took too long and was stopped. Try a narrower question.';
      case 'DEPENDENCY_UNAVAILABLE':
        return 'The model is unavailable right now (is Ollama running?). Please try again later.';
      case 'DEPENDENCY_FAILED':
        return 'The model failed to answer this question.';
      case 'VALIDATION_ERROR':
        return `The question must be 1–${MAX_AGENT_QUESTION_LENGTH} characters.`;
      default:
        return error.status === 0 || error.status >= 500
          ? 'The agent is unavailable. Please try again later.'
          : error.message;
    }
  }

  /** Blocks the button for `seconds`; returns them for the message. */
  private throttle(seconds: number): number {
    clearTimeout(this.throttleTimer);
    this.throttled.set(true);
    this.throttleTimer = setTimeout(() => this.throttled.set(false), seconds * 1000);
    return seconds;
  }
}
