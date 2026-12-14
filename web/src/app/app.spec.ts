import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App } from './app';
import { flushMe, httpTestingProviders, viewer } from './core/auth/test-helpers';

describe('App shell', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter([]), ...httpTestingProviders()],
    }).compileComponents();
  });

  afterEach(() => TestBed.inject(HttpTestingController).verify());

  async function render(user: Parameters<typeof flushMe>[0]): Promise<HTMLElement> {
    const fixture = TestBed.createComponent(App);
    flushMe(user);
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('offers login to an anonymous user', async () => {
    const root = await render(null);
    expect(root.querySelector('header a[href="/login"]')?.textContent).toContain('Log in');
  });

  it('shows the user, role and a logout button when logged in', async () => {
    const root = await render(viewer);
    const header = root.querySelector('header')?.textContent ?? '';
    expect(header).toContain(viewer.email);
    expect(header).toContain('(viewer)');
    expect(root.querySelector('header button')?.textContent).toContain('Log out');
  });
});
