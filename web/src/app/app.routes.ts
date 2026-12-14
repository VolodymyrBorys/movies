import type { Routes } from '@angular/router';
import { guestOnly, requireRole } from './core/auth/auth.guards';

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'movies' },
  {
    path: 'movies',
    title: 'Movies',
    loadComponent: () => import('./features/movies/movie-list-page').then((m) => m.MovieListPage),
  },
  {
    path: 'movies/:id',
    title: 'Movie · Movies',
    loadComponent: () =>
      import('./features/movies/movie-details-page').then((m) => m.MovieDetailsPage),
  },
  {
    // P8.6 agent: viewer+ on the server too (POST /v1/agent/ask).
    path: 'ask',
    title: 'Ask · Movies',
    canActivate: [requireRole('viewer')],
    loadComponent: () => import('./features/ask/ask-page').then((m) => m.AskPage),
  },
  {
    path: 'login',
    title: 'Log in · Movies',
    canActivate: [guestOnly],
    loadComponent: () => import('./features/auth/login-page').then((m) => m.LoginPage),
  },
  {
    path: 'account',
    title: 'Account · Movies',
    canActivate: [requireRole('viewer')],
    loadComponent: () => import('./features/auth/account-page').then((m) => m.AccountPage),
  },
  {
    path: 'forbidden',
    title: 'Access denied · Movies',
    loadComponent: () => import('./features/errors/forbidden-page').then((m) => m.ForbiddenPage),
  },
  { path: '**', redirectTo: 'movies' },
];
