import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { httpTestingProviders } from '../auth/test-helpers';
import { AgentApi } from './agent-api';
import { ApiError } from './api-error';
import type { AgentAnswer } from './api.types';

const data: AgentAnswer = {
  answer: 'Yes.',
  stopReason: 'answered',
  model: 'qwen3:8b',
  steps: 1,
  toolCalls: [],
  usage: { inputTokens: 10, outputTokens: 2 },
  durationMs: 1000,
};

describe('AgentApi', () => {
  let api: AgentApi;
  let backend: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [...httpTestingProviders()] });
    api = TestBed.inject(AgentApi);
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('POSTs the question and unwraps data', async () => {
    const result = firstValueFrom(api.ask('Is it?'));
    const req = backend.expectOne('/v1/agent/ask');
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ question: 'Is it?' });
    req.flush({ data });
    await expect(result).resolves.toEqual(data);
  });

  it('surfaces errors as ApiError with Retry-After', async () => {
    const result = firstValueFrom(api.ask('Is it?'));
    backend
      .expectOne('/v1/agent/ask')
      .flush(
        { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
        { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '30' } },
      );
    const error = await result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).retryAfterSeconds).toBe(30);
  });
});
