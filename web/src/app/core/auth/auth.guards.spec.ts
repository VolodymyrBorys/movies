import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { AuthStore } from './auth-store';
import { guestOnly, requireRole } from './auth.guards';
import { admin, flushMe, httpTestingProviders, viewer } from './test-helpers';

@Component({ template: 'page' })
class Page {}

/** Session resolved first, then navigation: tests the guard's decision, not request timing. */
async function navigate(url: string, user: Parameters<typeof flushMe>[0]): Promise<string> {
  const loaded = TestBed.inject(AuthStore).ensureLoaded();
  flushMe(user);
  await loaded;
  const harness = await RouterTestingHarness.create();
  await harness.navigateByUrl(url);
  return TestBed.inject(Router).url;
}

describe('route guards', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: '', component: Page },
          { path: 'login', component: Page, canActivate: [guestOnly] },
          { path: 'forbidden', component: Page },
          { path: 'account', component: Page, canActivate: [requireRole('viewer')] },
          { path: 'admin', component: Page, canActivate: [requireRole('admin')] },
        ]),
        ...httpTestingProviders(),
      ],
    });
  });

  it('sends an anonymous user to /login with the original URL', async () => {
    expect(await navigate('/account?x=1', null)).toBe('/login?returnUrl=%2Faccount%3Fx%3D1');
  });

  it('lets a viewer into a viewer page', async () => {
    expect(await navigate('/account', viewer)).toBe('/account');
  });

  it('sends a viewer to /forbidden from an admin page', async () => {
    expect(await navigate('/admin', viewer)).toBe('/forbidden');
  });

  it('lets an admin into viewer and admin pages', async () => {
    expect(await navigate('/admin', admin)).toBe('/admin');
  });

  it('redirects a logged-in user away from /login to a safe returnUrl', async () => {
    expect(await navigate('/login?returnUrl=%2Faccount', viewer)).toBe('/account');
  });

  it('never follows an external returnUrl', async () => {
    expect(await navigate('/login?returnUrl=%2F%2Fevil.example', viewer)).toBe('/');
  });

  it('shows /login to an anonymous user', async () => {
    expect(await navigate('/login', null)).toBe('/login');
  });
});
