import { HttpTestingController } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AuthStore } from '../../core/auth/auth-store';
import { httpTestingProviders, viewer } from '../../core/auth/test-helpers';
import { LoginPage } from './login-page';

@Component({ template: 'target' })
class Target {}

describe('LoginPage', () => {
  let harness: RouterTestingHarness;
  let backend: HttpTestingController;

  async function open(url = '/login'): Promise<HTMLElement> {
    harness = await RouterTestingHarness.create();
    await harness.navigateByUrl(url, LoginPage);
    const root = harness.routeNativeElement;
    if (root === null) throw new Error('login page did not render');
    return root;
  }

  function fill(root: HTMLElement, email: string, password: string): void {
    const set = (id: string, value: string) => {
      const input = root.querySelector<HTMLInputElement>(`#${id}`);
      if (!input) throw new Error(`#${id} missing`);
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    set('email', email);
    set('password', password);
  }

  async function submit(root: HTMLElement): Promise<void> {
    root.querySelector('form')?.dispatchEvent(new Event('submit'));
    await harness.fixture.whenStable();
  }

  function button(root: HTMLElement): HTMLButtonElement {
    const el = root.querySelector<HTMLButtonElement>('button[type=submit]');
    if (!el) throw new Error('submit button missing');
    return el;
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      // No guard here: the page itself is under test (guards have their own spec).
      providers: [
        provideRouter([
          { path: 'login', component: LoginPage },
          { path: 'account', component: Target },
          { path: '', component: Target },
        ]),
        ...httpTestingProviders(),
      ],
    });
    backend = TestBed.inject(HttpTestingController);
  });

  afterEach(() => backend.verify());

  it('does not call the API for an invalid form', async () => {
    const root = await open();
    fill(root, 'not-an-email', '');
    await submit(root);
    backend.expectNone('/v1/auth/login');
    harness.detectChanges();
    expect(root.textContent).toContain('Enter a valid email.');
  });

  it('logs in and goes to the safe returnUrl', async () => {
    const root = await open('/login?returnUrl=%2Faccount');
    fill(root, viewer.email, 'secret');
    root.querySelector('form')?.dispatchEvent(new Event('submit'));
    backend.expectOne('/v1/auth/login').flush({ data: { user: viewer } });
    await harness.fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/account');
    expect(TestBed.inject(AuthStore).user()).toEqual(viewer);
  });

  it('ignores an external returnUrl after login', async () => {
    const root = await open('/login?returnUrl=https%3A%2F%2Fevil.example');
    fill(root, viewer.email, 'secret');
    root.querySelector('form')?.dispatchEvent(new Event('submit'));
    backend.expectOne('/v1/auth/login').flush({ data: { user: viewer } });
    await harness.fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/');
  });

  it('shows one generic message for bad credentials and clears the password', async () => {
    const root = await open();
    fill(root, viewer.email, 'wrong');
    root.querySelector('form')?.dispatchEvent(new Event('submit'));
    backend
      .expectOne('/v1/auth/login')
      .flush(
        { error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } },
        { status: 401, statusText: 'x' },
      );
    await harness.fixture.whenStable();
    harness.detectChanges();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('Invalid email or password.');
    expect(root.querySelector<HTMLInputElement>('#password')?.value).toBe('');
    expect(TestBed.inject(Router).url).toBe('/login');
  });

  it('disables the button for Retry-After seconds on 429', async () => {
    // Real timers: fake ones stall zoneless `whenStable`. Retry-After 1 s keeps the test short.
    const root = await open();
    fill(root, viewer.email, 'pw');
    root.querySelector('form')?.dispatchEvent(new Event('submit'));
    backend
      .expectOne('/v1/auth/login')
      .flush(
        { error: { code: 'RATE_LIMITED', message: 'Too many requests' } },
        { status: 429, statusText: 'x', headers: { 'Retry-After': '1' } },
      );
    await harness.fixture.whenStable();
    harness.detectChanges();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('Try again in 1 s');
    expect(button(root).disabled).toBe(true);

    // A second submit while throttled sends nothing.
    fill(root, viewer.email, 'pw');
    await submit(root);
    backend.expectNone('/v1/auth/login');

    await new Promise((resolve) => setTimeout(resolve, 1100));
    harness.detectChanges();
    expect(button(root).disabled).toBe(false);
  });
});
