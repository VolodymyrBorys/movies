import {
  expect,
  test,
  type BrowserContext,
  type ConsoleMessage,
  type Page,
} from '@playwright/test';

/*
 * P13.7 — the UI end to end in a real browser (Chromium) against the real API.
 *
 * Needs: API (`npm run dev`), worker (`npm run worker`: default REVIEW_GENERATOR=ollama needs Ollama with qwen3:8b; REVIEW_GENERATOR=gemini (stub) is enough), UI (started
 * here if not running), an ADMIN user, Chromium (`cd web && npx playwright install chromium`).
 *
 *   export AUTH_EMAIL=you@example.io                    # role admin
 *   read -rs "AUTH_PASSWORD?Password: "; export AUTH_PASSWORD; echo      # zsh
 *   cd web && npm run e2e
 *
 * Side effects on the API's database: the first movie of the list gets two status changes and is
 * then set back to its original status (version +3, list cache invalidated); one review job for it
 * (no live Gemini); one session, deleted by the logout test.
 */

const EMAIL = process.env['AUTH_EMAIL'];
const PASSWORD = process.env['AUTH_PASSWORD'];
const SESSION_COOKIE = '__Host-sid';
const STATUSES = ['draft', 'published', 'archived'] as const;

test.describe.configure({ mode: 'serial' });

/** Console errors and failed /v1 responses seen by a page. */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  page.on('response', (res) => {
    if (res.url().includes('/v1/') && res.status() >= 400)
      errors.push(`${res.status()} ${res.url()}`);
  });
  return errors;
}

async function logIn(page: Page): Promise<void> {
  await page.getByLabel('Email').fill(EMAIL ?? '');
  await page.getByLabel('Password').fill(PASSWORD ?? '');
  await page.getByRole('button', { name: 'Log in' }).click();
}

test('anonymous: no console errors (P13 Q4; on the edge also no CSP violations) and /account redirects to login', async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto('/movies');
  await expect(page.getByRole('heading', { name: 'Movies' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Movies' })).toBeVisible();
  expect(errors).toEqual([]);

  await page.goto('/account');
  await expect(page).toHaveURL(/\/login\?returnUrl=%2Faccount$/);
});

test.describe('logged in (one session)', () => {
  let context: BrowserContext;
  let page: Page;
  let movieUrl = '';

  test.beforeAll(async ({ browser }) => {
    // Only these tests need credentials; the anonymous test above runs without them.
    if (!EMAIL || !PASSWORD) {
      throw new Error(
        'export AUTH_EMAIL and AUTH_PASSWORD (an admin user) in the shell that runs `npm run e2e`',
      );
    }
    context = await browser.newContext();
    page = await context.newPage();
  });

  test.afterAll(async () => {
    // undefined when beforeAll threw (missing credentials): don't mask that error
    await context?.close();
  });

  test('login returns to returnUrl; the session cookie is HttpOnly, Secure, SameSite=Strict, host-only', async () => {
    await page.goto('/login?returnUrl=%2Faccount');
    await logIn(page);
    await expect(page).toHaveURL(/\/account$/);
    await expect(page.getByRole('main')).toContainText(EMAIL ?? '');
    await expect(page.getByRole('main')).toContainText('admin');

    const cookie = (await context.cookies()).find((c) => c.name === SESSION_COOKIE);
    expect(cookie, 'browser stored the session cookie over http://localhost').toBeDefined();
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
      // Host-only cookie for the page's host (localhost on the dev server, 127.0.0.1 on the kind edge).
      domain: new URL(page.url()).hostname,
    });
    // HttpOnly in practice: page scripts cannot read the token.
    expect(await page.evaluate(() => document.cookie)).not.toContain(SESSION_COOKIE);
  });

  test('list: keyset "Load more" appends, a movie opens its details', async () => {
    await page.goto('/movies');
    const items = page.getByRole('list', { name: 'Movies' }).getByRole('listitem');
    await expect(items.first()).toBeVisible();
    const firstPage = await items.count();

    const loadMore = page.getByRole('button', { name: 'Load more' });
    if (await loadMore.isVisible()) {
      await loadMore.click();
      await expect.poll(() => items.count()).toBeGreaterThan(firstPage);
      // No duplicates across the page boundary.
      const hrefs = await items
        .getByRole('link')
        .evaluateAll((links) => links.map((a) => a.getAttribute('href')));
      expect(new Set(hrefs).size).toBe(hrefs.length);
    }

    await items.first().getByRole('link').click();
    await expect(page).toHaveURL(/\/movies\/[0-9a-f-]{36}$/);
    await expect(page.getByText('Release year')).toBeVisible();
    movieUrl = new URL(page.url()).pathname;
  });

  test('two tabs: the second save gets 412, sees the latest version, saves again; status restored', async () => {
    expect(movieUrl, 'set by the list test').not.toBe('');
    const tabA = page;
    const tabB = await context.newPage();
    await tabA.goto(movieUrl);
    await tabB.goto(movieUrl);

    const radio = (tab: Page, status: string) =>
      tab.getByRole('radio', { name: status, exact: true });
    const original = (await Promise.all(STATUSES.map((s) => radio(tabA, s).isChecked()))).findIndex(
      Boolean,
    );
    expect(original).toBeGreaterThanOrEqual(0);
    const [first, second] = STATUSES.filter((_, i) => i !== original) as [string, string];
    const originalStatus = STATUSES[original] ?? 'draft';

    // A saves first.
    await radio(tabA, first).check();
    const patchA = tabA.waitForResponse((r) => r.request().method() === 'PATCH');
    await tabA.getByRole('button', { name: 'Save' }).click();
    expect((await patchA).status()).toBe(200);
    await expect(tabA.getByText(/Saved — version \d+\./)).toBeVisible();

    // B still holds the old ETag → 412, then the page shows the latest version.
    await radio(tabB, second).check();
    const patchB = tabB.waitForResponse((r) => r.request().method() === 'PATCH');
    await tabB.getByRole('button', { name: 'Save' }).click();
    expect((await patchB).status()).toBe(412);
    const conflict = tabB.getByRole('alert').filter({ hasText: 'Someone else changed this movie' });
    await expect(conflict).toContainText(`It is now ${first}`);
    await expect(conflict).toContainText(`Your change to ${second} was not saved`);
    await expect(radio(tabB, second)).toBeChecked();

    // The user decides to apply their change to the latest version.
    const retryB = tabB.waitForResponse((r) => r.request().method() === 'PATCH');
    await tabB.getByRole('button', { name: 'Save' }).click();
    expect((await retryB).status()).toBe(200);
    await expect(conflict).toBeHidden();

    // Restore the original status (leave the data as found).
    await radio(tabB, originalStatus).check();
    const restore = tabB.waitForResponse((r) => r.request().method() === 'PATCH');
    await tabB.getByRole('button', { name: 'Save' }).click();
    expect((await restore).status()).toBe(200);
    await tabB.close();
  });

  test('review: one POST, then GET polling until the review appears', async () => {
    test.setTimeout(150_000);
    await page.goto(movieUrl);
    const posts: number[] = [];
    let polls = 0;
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/review')) posts.push(Date.now());
      if (r.method() === 'GET' && r.url().includes('/v1/review-jobs/')) polls++;
    });

    const post = page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().endsWith('/review'),
    );
    await page.getByRole('button', { name: 'Request review' }).click();
    const postStatus = (await post).status();
    expect([200, 202], 'POST review (429 = review rate limit, wait a minute)').toContain(
      postStatus,
    );

    const review = page.locator('blockquote');
    const problem = page
      .getByRole('alert')
      .filter({ hasText: /failed|longer than expected|Too many|unavailable/ });
    await expect(review.or(problem)).toBeVisible({ timeout: 130_000 });
    await expect(problem, 'is the worker running? (npm run worker)').toBeHidden();
    await expect(review).not.toBeEmpty();
    expect(posts, 'never a second (billable) POST by itself').toHaveLength(1);
    // 202 → the job was polled by GET; 200 → a review for this version already existed, no polling.
    if (postStatus === 202) expect(polls).toBeGreaterThan(0);
    else expect(polls).toBe(0);
  });

  test('logout clears the session in the browser', async () => {
    await page.goto('/movies');
    await page.getByRole('button', { name: 'Log out' }).click();
    await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible();
    expect((await context.cookies()).find((c) => c.name === SESSION_COOKIE)).toBeUndefined();
    await page.goto('/account');
    await expect(page).toHaveURL(/\/login\?returnUrl=%2Faccount$/);
  });
});
