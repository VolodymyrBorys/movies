import { Component, inject } from '@angular/core';
import { AuthStore } from '../../core/auth/auth-store';

/** Viewer+ page: proves the role guard end to end and shows what the API says about the session. */
@Component({
  selector: 'app-account-page',
  template: `
    <h1 class="mb-4 text-2xl font-semibold">Account</h1>
    @if (auth.user(); as user) {
      <dl
        class="border-border bg-surface grid max-w-md grid-cols-[8rem_1fr] gap-2 rounded-lg border p-6"
      >
        <dt class="text-muted">Email</dt>
        <dd>{{ user.email }}</dd>
        <dt class="text-muted">Role</dt>
        <dd>{{ user.role }}</dd>
      </dl>
    }
  `,
})
export class AccountPage {
  protected readonly auth = inject(AuthStore);
}
