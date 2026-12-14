import { Component, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterOutlet } from '@angular/router';
import { AuthStore } from './core/auth/auth-store';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink],
  templateUrl: './app.html',
})
export class App {
  protected readonly auth = inject(AuthStore);
  private readonly router = inject(Router);
  protected readonly logoutError = signal<string | null>(null);

  constructor() {
    // Header needs the session; guards share the same request.
    void this.auth.ensureLoaded();
  }

  protected async logout(): Promise<void> {
    this.logoutError.set(null);
    try {
      await this.auth.logout();
      await this.router.navigateByUrl('/');
    } catch {
      // The server session may still exist: say so instead of pretending to be logged out.
      this.logoutError.set('Logout failed. Please try again.');
    }
  }
}
