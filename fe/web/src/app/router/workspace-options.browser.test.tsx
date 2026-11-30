import '../../styles/entry.css';
import { cleanup } from '@testing-library/react';
import { afterEach,expect,it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureBootstrap } from './session-contract-fixture.ts';

afterEach(() => {
  cleanup();
  document.getElementById('root')?.remove();
});

it('renders Host workspace choices and requires a new choice when the selected mode disappears', async () => {
  await page.viewport(1280, 850);
  const fixture = renderDailyFixture({
    initial: '/area/project-area/new',
    reply: (request) => {
      const ok = (body: unknown) => ({ status: 200, statusText: 'OK', body });
      if (request.path === '/api/v1/areas')
        return ok([{ id: 'project-area', name: 'Project', color: '#123456', defaultCwd: '/repo', createdAtMs: 1, updatedAtMs: 1 }]);
      if (request.path === '/api/v1/templates') return ok([{ id: 'dev', title: 'Development', tasks: [], availability: { status: 'ready' } }]);
      const url = new URL(request.path, 'http://fixture.test');
      if (url.pathname === '/api/v1/areas/project-area/workspace-options') {
        const direct = { id: 'direct', label: 'Direct from Host', description: 'Use the source directory.' };
        return url.searchParams.get('cwd') === '/repo'
          ? ok({ defaultId: 'jj', options: [
            { id: 'jj', label: 'Jujutsu from Host', description: 'Create a JJ workspace.' },
            { id: 'git', label: 'Git from Host', description: 'Create a Git worktree.' },
            direct,
          ] })
          : ok({ defaultId: null, options: [direct] });
      }
      if (url.pathname === '/api/v1/fs/listdir') {
        const path = url.searchParams.get('path') ?? '/repo';
        return ok({ path, parent: '/', entries: path === '/repo' ? [{ name: 'other', is_dir: true }] : [] });
      }
      if (request.path === '/api/v1/tracks' && request.method === 'POST')
        return { status: 400, statusText: 'Bad Request', body: { code: 'invalid_argument', error: 'Captured request' } };
      return undefined;
    },
  });

  await expect.element(page.getByRole('combobox', { name: 'Template', exact: true })).not.toBeInTheDocument();
  const repo = page.getByRole('button', { name: /^Repo:/ });
  const create = page.getByRole('button', { name: 'Create track' });
  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Keep the draft');
  await expect.element(create).toBeEnabled();
  await repo.click();
  await expect.element(page.getByRole('menuitem', { name: /Jujutsu from Host/ })).toBeVisible();
  await page.getByRole('menuitem', { name: /Git from Host/ }).click();

  await repo.click();
  await page.getByRole('menuitem', { name: /^Change folder…/ }).click();
  await page.getByRole('option', { name: 'other' }).click();
  await page.getByRole('button', { name: 'Select this directory' }).click();
  await expect.element(create).toBeDisabled();
  await repo.click();
  await expect.element(page.getByRole('menuitem', { name: /Git from Host/ })).not.toBeInTheDocument();
  await page.getByRole('menuitem', { name: /Direct from Host/ }).click();
  await create.click();

  const request = fixture.requests.find((item) => item.path === '/api/v1/tracks' && item.method === 'POST');
  expect(request?.body).toMatchObject({ cwd: '/repo/other', workspaceOptionId: 'direct' });
  expect(request?.body).not.toHaveProperty('firstMessage');
  expect(request?.body).not.toHaveProperty('workspaceDriver');
  expect(request?.body).not.toHaveProperty('templateId');
  expect(fixture.requests.some(item => item.path === '/api/v1/templates')).toBe(false);
});

it('selects Use source folder by default for plain directories and allows switching to Copy into a workspace', async () => {
  await page.viewport(1280, 850);
  const fixture = renderDailyFixture({
    initial: '/area/plain-area/new',
    reply: (request) => {
      const ok = (body: unknown) => ({ status: 200, statusText: 'OK', body });
      if (request.path === '/api/v1/areas')
        return ok([{ id: 'plain-area', name: 'Plain', color: '#123456', defaultCwd: '/plain-folder', createdAtMs: 1, updatedAtMs: 1 }]);
      const url = new URL(request.path, 'http://fixture.test');
      if (url.pathname === '/api/v1/areas/plain-area/workspace-options') {
        return ok({
          defaultId: 'direct',
          options: [
            { id: 'direct', label: 'Use source folder', description: 'Work directly in the selected directory.' },
            { id: 'copy', label: 'Copy into a workspace', description: 'Copy the source files into an isolated directory.' },
          ],
        });
      }
      if (request.path === '/api/v1/tracks' && request.method === 'POST')
        return { status: 400, statusText: 'Bad Request', body: { code: 'invalid_argument', error: 'Captured request' } };
      return undefined;
    },
  });

  const repo = page.getByRole('button', { name: /^Repo:/ });
  const create = page.getByRole('button', { name: 'Create track' });
  await expect.element(repo).toHaveTextContent(/Use source folder/);

  await repo.click();
  const modeGroup = page.getByRole('group', { name: 'Workspace mode' });
  const items = modeGroup.getByRole('menuitem');
  const directItem = items.nth(0);
  const copyItem = items.nth(1);
  await expect.element(directItem).toHaveTextContent('Use source folder');
  await expect.element(directItem).toHaveTextContent('Selected');
  await expect.element(copyItem).toHaveTextContent('Copy into a workspace');
  await expect.element(copyItem).not.toHaveTextContent('Selected');
  await userEvent.keyboard('{Escape}');
  await expect.element(modeGroup).not.toBeInTheDocument();

  await page.getByRole('combobox', { name: 'What this track should do' }).fill('Work in plain folder');
  await expect.element(create).toBeEnabled();
  await create.click();

  await expect.poll(() =>
    fixture.requests.filter((item) => item.path === '/api/v1/tracks' && item.method === 'POST').length,
  ).toBe(1);
  const firstPost = fixture.requests.find((item) => item.path === '/api/v1/tracks' && item.method === 'POST');
  expect(firstPost?.body).toMatchObject({ cwd: '/plain-folder', workspaceOptionId: 'direct' });
  expect(firstPost?.body).not.toHaveProperty('workspaceDriver');

  await repo.click();
  await page.getByRole('menuitem', { name: /Copy into a workspace/ }).click();
  await expect.element(repo).toHaveTextContent(/Copy into a workspace/);
  await create.click();

  await expect.poll(() =>
    fixture.requests.filter((item) => item.path === '/api/v1/tracks' && item.method === 'POST').length,
  ).toBe(2);
  const posts = fixture.requests.filter((item) => item.path === '/api/v1/tracks' && item.method === 'POST');
  expect(posts[1]?.body).toMatchObject({ cwd: '/plain-folder', workspaceOptionId: 'copy' });
  expect(posts[1]?.body).not.toHaveProperty('workspaceDriver');
});

it.each([
  { variant: 'standard approval', approval: 'Full access', singleRow: true },
  { variant: 'long approval', approval: 'Allow workspace changes and commands without confirmation across local and remote targets', singleRow: false },
])('keeps the desktop composer controls reachable when selecting OverlayFS ($variant)', async ({ approval, singleRow }) => {
  await page.viewport(1280, 850);
  const bootstrap = fixtureBootstrap(['codex']);
  const fixture = renderDailyFixture({ initial: '/area/project-area/new', reply: (request) => {
    const ok = (body: unknown) => ({ status: 200, statusText: 'OK', body });
    if (request.path === '/api/v1/areas') return ok([
      { id: 'project-area', name: 'Project', color: '#123456', defaultCwd: '/src/perga', createdAtMs: 1, updatedAtMs: 1 },
    ]);
    if (request.path.includes('/workspace-options')) return ok({ defaultId: 'git', options: [
      { id: 'git', label: 'Git worktree', description: 'Create a Git worktree.' },
      { id: 'overlayfs', label: 'OverlayFS workspace', description: 'Create an OverlayFS workspace.' },
    ] });
    if (request.path.startsWith('/api/v1/bootstrap')) return ok({ ...bootstrap, providers: bootstrap.providers.map(provider => ({
      ...provider, models: ['gpt-6.2-sol'],
      modelCatalog: [{ model: 'gpt-6.2-sol', displayName: 'Codex GPT-6.2-Sol', description: '', isDefault: true,
        defaultReasoningEffort: 'max', supportedReasoningEfforts: [{ reasoningEffort: 'max', description: '' }] }],
      permissionModes: [{ id: 'full-access', label: approval, description: '', tone: 'danger', isDefault: true }],
    })) });
    return undefined;
  } });

  try {
    const repo = page.getByRole('button', { name: /^Repo: perga/ });
    const controls = [page.getByRole('button', { name: 'Attach an image' }), repo,
      page.getByRole('button', { name: `Approvals: ${approval}` }),
      page.getByRole('button', { name: /^Model: Codex GPT-6\.2-Sol · max/ }),
      page.getByRole('button', { name: 'Create track' })];
    await page.getByRole('combobox', { name: 'What this track should do' }).fill('Work in this repository');
    for (const control of controls) await expect.element(control).toBeEnabled();
    await expect.element(repo).toHaveAccessibleName('Repo: perga · Git worktree (/src/perga)');
    const footer = repo.element().closest<HTMLElement>('[data-nc-composer-footer]')!;
    footer.closest<HTMLElement>('[data-nc-new-track-message]')!.style.inlineSize = '640px';
    await document.fonts.ready;
    expect(footer.clientWidth).toBe(624);

    const expectReachableControls = () => {
      const bounds = footer.getBoundingClientRect();
      const buttons = controls.map(control => control.element());
      const boxes = buttons.map(button => button.getBoundingClientRect());
      const centers = boxes.map(box => box.top + box.height / 2);
      if (singleRow) {
        expect(Math.max(...centers) - Math.min(...centers), 'vertical spread of footer controls').toBeLessThanOrEqual(4);
      }
      expect(footer.scrollWidth).toBe(footer.clientWidth);
      boxes.forEach((box, index) => {
        expect(box.left).toBeGreaterThanOrEqual(bounds.left);
        expect(box.right).toBeLessThanOrEqual(bounds.right + 0.5);
        expect(buttons[index].contains(document.elementFromPoint(box.left + box.width / 2, centers[index]))).toBe(true);
      });
    };

    expectReachableControls();
    await repo.click();
    await page.getByRole('menuitem', { name: /^OverlayFS workspace/ }).click();
    await expect.element(repo).toHaveAccessibleName('Repo: perga · OverlayFS workspace (/src/perga)');
    if (singleRow) await page.elementLocator(footer).screenshot({ path: './__screenshots__/new-track-overlayfs.png' });
    expectReachableControls();
    await repo.click();
    await expect.element(page.getByRole('menuitem', { name: /^OverlayFS workspace/ })).toHaveTextContent('Selected');
  } finally { fixture.client.clear(); }
});
