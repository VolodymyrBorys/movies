import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  selector: 'app-forbidden-page',
  imports: [RouterLink],
  template: `
    <h1 class="mb-2 text-2xl font-semibold">Access denied</h1>
    <p class="text-muted mb-4">Your role does not allow this page.</p>
    <a routerLink="/movies" class="text-primary underline">Back to movies</a>
  `,
})
export class ForbiddenPage {}
