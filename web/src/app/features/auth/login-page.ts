import { Component, DestroyRef, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiError } from '../../core/api/api-error';
import { AuthStore } from '../../core/auth/auth-store';
import { safeReturnUrl } from '../../core/auth/return-url';

@Component({
  selector: 'app-login-page',
  imports: [ReactiveFormsModule],
  templateUrl: './login-page.html',
})
export class LoginPage {
  private readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  protected readonly form = inject(NonNullableFormBuilder).group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', [Validators.required]],
  });

  protected readonly submitting = signal(false);
  protected readonly error = signal<string | null>(null);
  /** true while a 429's Retry-After is running: submitting again would only be rejected. */
  protected readonly throttled = signal(false);
  private throttleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.throttleTimer));
  }

  protected async submit(): Promise<void> {
    if (this.form.invalid || this.submitting() || this.throttled()) {
      this.form.markAllAsTouched();
      return;
    }
    this.submitting.set(true);
    this.error.set(null);
    const { email, password } = this.form.getRawValue();
    try {
      await this.auth.login(email, password);
      // The password never stays in memory longer than needed.
      this.form.controls.password.reset();
      const target = safeReturnUrl(this.route.snapshot.queryParamMap.get('returnUrl'));
      await this.router.navigateByUrl(target);
    } catch (error: unknown) {
      this.form.controls.password.reset();
      this.error.set(this.describe(error));
    } finally {
      this.submitting.set(false);
    }
  }

  private describe(error: unknown): string {
    if (!(error instanceof ApiError)) return 'Login failed. Please try again.';
    switch (error.code) {
      case 'INVALID_CREDENTIALS':
        // Same text for every reason (unknown email, wrong password, disabled user) — as the API.
        return 'Invalid email or password.';
      case 'RATE_LIMITED': {
        const seconds = error.retryAfterSeconds ?? 60;
        this.throttle(seconds);
        return `Too many login attempts. Try again in ${seconds} s.`;
      }
      case 'CSRF_REJECTED':
        return 'This page is not allowed to log in (origin rejected by the API).';
      default:
        return error.status === 0 || error.status >= 500
          ? 'The service is unavailable. Please try again later.'
          : error.message;
    }
  }

  private throttle(seconds: number): void {
    clearTimeout(this.throttleTimer);
    this.throttled.set(true);
    this.throttleTimer = setTimeout(() => this.throttled.set(false), seconds * 1000);
  }
}
