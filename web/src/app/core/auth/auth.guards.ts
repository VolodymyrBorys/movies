import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import type { UserRole } from '../api/api.types';
import { AuthStore } from './auth-store';
import { safeReturnUrl } from './return-url';

/** Anonymous → /login?returnUrl=…; logged in with a lower role → /forbidden. UX only: the API enforces. */
export function requireRole(role: UserRole): CanActivateFn {
  return async (_route, state) => {
    const auth = inject(AuthStore);
    const router = inject(Router);
    await auth.ensureLoaded();
    if (!auth.isLoggedIn()) {
      return router.createUrlTree(['/login'], { queryParams: { returnUrl: state.url } });
    }
    return auth.hasRole(role) ? true : router.createUrlTree(['/forbidden']);
  };
}

/** /login while logged in → go where the user wanted to go. */
export const guestOnly: CanActivateFn = async (route) => {
  const auth = inject(AuthStore);
  const router = inject(Router);
  await auth.ensureLoaded();
  return auth.isLoggedIn()
    ? router.parseUrl(safeReturnUrl(route.queryParamMap.get('returnUrl')))
    : true;
};
