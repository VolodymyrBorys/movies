import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthApi } from '../api/auth-api';
import type { SessionUser, UserRole } from '../api/api.types';

/** Same order as the server (src/modules/auth/auth.middleware.ts ROLE_RANK): admin ⊇ viewer. */
const ROLE_RANK: Record<UserRole, number> = { viewer: 1, admin: 2 };

/**
 * Who is logged in, as last told by the API. The session itself is the HttpOnly cookie: this store
 * only mirrors `GET /v1/auth/me` for rendering and routing decisions. The API checks the session and
 * role on every protected request; the UI state is a hint, never the authority.
 */
@Injectable({ providedIn: 'root' })
export class AuthStore {
  private readonly api = inject(AuthApi);

  /** undefined = not known yet (first `me` in flight); null = anonymous. */
  private readonly state = signal<SessionUser | null | undefined>(undefined);
  private loading: Promise<void> | null = null;

  readonly user = computed(() => this.state() ?? null);
  readonly resolved = computed(() => this.state() !== undefined);
  readonly isLoggedIn = computed(() => this.user() !== null);
  /** Set when `me` failed for a reason other than 401 (API down): the state is then unknown. */
  readonly loadError = signal<string | null>(null);

  hasRole(role: UserRole): boolean {
    const user = this.user();
    return user !== null && ROLE_RANK[user.role] >= ROLE_RANK[role];
  }

  /** Resolves the session once; concurrent callers (guards, header) share one request. */
  ensureLoaded(): Promise<void> {
    if (this.state() !== undefined) return Promise.resolve();
    this.loading ??= firstValueFrom(this.api.me())
      .then((user) => {
        this.loadError.set(null);
        this.state.set(user);
      })
      .catch((error: unknown) => {
        // Unknown ≠ anonymous, but routing needs an answer: treat as anonymous, show the error.
        this.loadError.set(error instanceof Error ? error.message : 'Session check failed');
        this.state.set(null);
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  async login(email: string, password: string): Promise<SessionUser> {
    const user = await firstValueFrom(this.api.login(email, password));
    this.loadError.set(null);
    this.state.set(user);
    return user;
  }

  /** Clears local state only after the server deleted the session (logout is idempotent there). */
  async logout(): Promise<void> {
    await firstValueFrom(this.api.logout());
    this.state.set(null);
  }

  /** Called on a 401 from a protected endpoint: the session expired or was revoked server-side. */
  markSessionLost(): void {
    this.state.set(null);
  }
}
