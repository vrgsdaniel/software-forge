import { readFile } from 'node:fs/promises';
import { expect, test, type Page, type Route } from 'playwright/test';

const html = await readFile(new URL('./../../floor.html', import.meta.url), 'utf8');
const script = await readFile(new URL('./../../floor.js', import.meta.url), 'utf8');
const css = await readFile(new URL('./../../floor.css', import.meta.url), 'utf8');

const task = (id: string, title: string, state: string, extra: Record<string, unknown> = {}) => ({
  id, title, state, revision: 2, brief: `Brief for ${title}`, canRevise: false,
  canFollowUp: false, canInspect: false, reviews: [], ...extra,
});
const project = (id: string, label: string, tasks: object[], history: object[] = []) => ({
  id, label, source: 'ready', planner: true, history, tasks,
  units: [{ id: 'planner', label: `${label} planner`, role: 'Planner', lifetime: 'persistent',
    activity: id === 'alpha' ? 'waiting' : 'idle', worktree: `${id}/planner`,
    canOpenTerminal: true, canOpenDiff: false }],
});
const floor = (alphaTasks: object[], betaTasks: object[], betaHistory: object[] = []) => ({
  token: 'synthetic-token',
  capacity: { active: 0, queued: 0, limit: 2 },
  orchestrator: { configured: false, handoffs: [], instructions: [], instructionLaunchError: null },
  projects: [project('alpha', 'Alpha', alphaTasks), project('beta', 'Beta', betaTasks, betaHistory)],
});

async function visit(page: Page, snapshot: object, check: (page: Page) => Promise<void>,
  onTask?: (route: Route) => Promise<void>) {
  const unexpected: string[] = [];
  const pageErrors: Error[] = [];
  page.on('pageerror', error => pageErrors.push(error));
  await page.route('**/*', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/floor.html') return route.fulfill({ contentType: 'text/html', body: html });
    if (pathname === '/floor.js') return route.fulfill({ contentType: 'text/javascript', body: script });
    if (pathname === '/floor.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (pathname === '/api/floor') return route.fulfill({ json: snapshot });
    if (pathname.startsWith('/api/tasks/') && onTask) return onTask(route);
    if (pathname === '/favicon.ico') return route.fulfill({ status: 404 });
    unexpected.push(`${route.request().method()} ${pathname}`);
    return route.fulfill({ status: 404, json: { error: 'Unexpected request' } });
  });
  await page.goto('http://127.0.0.1:45551/floor.html');
  await page.getByText('Orca connected: 2 / 2 projects').waitFor();
  await check(page);
  expect(pageErrors).toEqual([]);
  expect(unexpected).toEqual([]);
}

test('project selection scopes units and task states, and explains unavailable review', async ({ page }) => {
  const snapshot = floor([
    task('draft', 'Draft integration', 'draft', { canRevise: true }),
    task('blocked', 'Unconfirmed change', 'reported', {
      reviewEvidence: 'unknown', reviewDetail: 'Checkout change has not been confirmed.',
    }),
  ], [task('queued', 'Queued deployment', 'queued')]);
  await visit(page, snapshot, async page => {
    const filter = page.getByRole('combobox', { name: 'Project' });
    expect(await page.locator('#save-draft').isDisabled()).toBe(true);
    expect(await page.locator('#task-list article:visible').count()).toBe(3);
    await filter.selectOption('alpha');
    expect(new URL(page.url()).searchParams.get('project')).toBe('alpha');
    expect(await page.locator('#save-draft').isEnabled()).toBe(true);
    expect(await page.locator('#task-list article:visible').count()).toBe(2);
    expect(await page.locator('.district:visible').count()).toBe(1);
    await page.getByRole('button', { name: 'Alpha planner' }).first().click();
    expect(await page.locator('#unit-heading').textContent()).toBe('Alpha planner');
    const draft = page.locator('#task-list article').filter({ hasText: 'Alpha: Draft integration' });
    expect(await draft.locator('.badge').textContent()).toBe('Plan v2 · Awaiting approval');
    expect(await draft.getByRole('button', { name: 'Approve & dispatch' }).isEnabled()).toBe(true);
    const blocked = page.locator('#task-list article').filter({ hasText: 'Alpha: Unconfirmed change' });
    expect(await blocked.getByRole('button', { name: 'Request review' }).isDisabled()).toBe(true);
    expect(await blocked.getByText('Review unavailable: Change evidence is not confirmed: Checkout change has not been confirmed.').count()).toBe(1);
    await filter.selectOption('beta');
    expect(await page.locator('#task-list article:visible').count()).toBe(1);
    expect(await page.locator('#unit-heading').textContent()).toBe('Beta planner');
    expect(await page.locator('#task-list article:visible .badge').first().textContent()).toBe('Plan v2 · Queued for a worker');
  });
});

test('current and stale review outcomes appear separately, with task and review history', async ({ page }) => {
  const snapshot = floor([], [task('reviewed', 'Reviewed patch', 'reported', {
    reviewEvidence: 'current', reviews: [
      { id: 'old', state: 'stale', outcome: 'no_findings', evidence: 'stale', session: 'old-seat', findings: 'Old patch looked good.' },
      { id: 'new', state: 'reported', outcome: 'changes_requested', evidence: 'current', session: 'new-seat', findings: 'Fix the edge case.', delivery: 'pending' },
    ],
  })], [{ taskId: 'reviewed', label: 'Worker report', text: 'Ready for review.' }]);
  await visit(page, snapshot, async page => {
    await page.getByRole('combobox', { name: 'Project' }).selectOption('beta');
    const card = page.locator('#task-list article:visible');
    const current = card.locator('.review-current');
    expect(await current.getByRole('heading').textContent()).toBe('Current review');
    expect(await current.textContent()).toContain('Changes requested · reported');
    expect(await current.textContent()).toContain('Current: matches the confirmed plan and change');
    expect(await current.textContent()).toContain('Fix the edge case.');
    expect(await current.getByRole('button', { name: 'Send findings to worker' }).isEnabled()).toBe(true);
    const history = card.locator('.review-history');
    await history.locator('summary').click();
    expect(await history.textContent()).toContain('No findings · stale');
    expect(await history.textContent()).toContain('Stale: the reviewed plan or change is no longer current');
    expect(await history.textContent()).toContain('Old patch looked good.');
    const taskHistory = card.locator('.task-history');
    await taskHistory.locator('summary').click();
    expect(await taskHistory.textContent()).toContain('Worker report: Ready for review.');
  });
});

test('review requests and findings display pending and error feedback without duplicate submissions', async ({ page }) => {
  const snapshot = floor([], [
    task('new-review', 'New review', 'reported', { reviewEvidence: 'current' }),
    task('findings', 'Findings', 'reported', { reviewEvidence: 'current', reviews: [
      { id: 'review-1', state: 'reported', outcome: 'changes_requested', evidence: 'current', findings: 'Fix the edge case.' },
    ] }),
  ]);
  const calls: { action: string; body: Record<string, string | number>; token: string | null }[] = [];
  let release: (() => void) | undefined;
  let hold = true;
  await visit(page, snapshot, async page => {
    await page.getByRole('combobox', { name: 'Project' }).selectOption('beta');
    const requested = page.locator('#task-list article').filter({ hasText: 'Beta: New review' });
    const request = requested.getByRole('button', { name: 'Request review' });
    await request.click();
    await requested.getByText('Review request: Requesting review…').waitFor();
    expect(await request.isDisabled()).toBe(true);
    await expect.poll(() => calls.length).toBe(1);
    release?.();
    await requested.getByText('Review request: Review capacity changed.').waitFor();
    expect(await request.isEnabled()).toBe(true);
    hold = false;
    await request.click();
    await requested.getByText('Review request: Review queued.').waitFor();
    expect(calls.slice(0, 2).map(call => call.body.attemptId)).toEqual([calls[0].body.attemptId, calls[0].body.attemptId]);
    expect(calls[0].body.attemptId).toBeTruthy();

    const findings = page.locator('#task-list article').filter({ hasText: 'Beta: Findings' });
    const send = findings.getByRole('button', { name: 'Send findings to worker' });
    hold = true;
    await send.click();
    await findings.getByText('Send findings: Sending findings…').waitFor();
    expect(await send.isDisabled()).toBe(true);
    await expect.poll(() => calls.length).toBe(3);
    release?.();
    await findings.getByText('Send findings: Worker inbox unavailable.').waitFor();
    expect(await send.isEnabled()).toBe(true);
    expect(calls[2].body).toMatchObject({ project: 'beta', id: 'findings', revision: 2, attemptId: 'review-1' });
    expect(calls.map(call => call.action)).toEqual(['review', 'review', 'review-feedback']);
    expect(calls.every(call => call.token === 'synthetic-token')).toBe(true);
  }, async route => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1)!;
    calls.push({ action, body: route.request().postDataJSON(), token: route.request().headers()['x-forge-token'] ?? null });
    if (hold) {
      const gate = Promise.withResolvers<void>();
      release = gate.resolve;
      await gate.promise;
    }
    const error = action === 'review' ? 'Review capacity changed.' : 'Worker inbox unavailable.';
    await route.fulfill({ status: hold ? 503 : 200, json: hold ? { error } : { message: 'Review queued.' } });
  });
});
