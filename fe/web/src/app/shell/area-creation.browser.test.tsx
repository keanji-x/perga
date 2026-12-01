import '../../styles/entry.css';
import { AREA, setup } from './mobile-browser-fixture.tsx';
import { createReadReceiptsKernel } from '../providers/read-receipts-fixture.tsx';
import { cleanup } from '@testing-library/react';
import { createBrowserHistory } from '@tanstack/react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ApiRequest } from '../../../../core/api/types.ts';

afterEach(cleanup);

it('exposes the folder choices inside the New area dialog before a name is entered', async () => {
  await page.viewport(1280, 800);
  const requests: ApiRequest[] = [];
  setup('/', AREA.name, (request) => requests.push(request));
  await page.getByRole('button', { name: 'New area', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New area', exact: true });
  const folder = dialog.getByRole('button', { name: 'Default folder', exact: true });
  await folder.click();
  await expect.element(dialog.getByRole('menuitem', { name: /^Default.*Selected$/ })).toBeVisible();
  const chooseFolder = dialog.getByRole('menuitem', { name: 'Choose folder…', exact: true });
  await expect.element(chooseFolder).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(folder).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await chooseFolder.click();
  const directoryPicker = page.getByRole('dialog', { name: 'Choose a directory', exact: true });
  await directoryPicker.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(folder).toHaveFocus();
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Research');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(requests.find(({ method, path }) => method === 'POST' && path === '/api/v1/areas')?.body)
    .toMatchObject({ name: 'Research', defaultCwd: null });
});

describe('creating an Area after navigation changes', () => {
  it.each(['Back', 'same-URL push', 'same-URL replace'] as const)('keeps the current history entry after %s during creation', async (navigation) => {
    await page.viewport(390, 844);
    // Native Back must not traverse the browser runner's own history.
    const host = window.open(new URL('../router/native-history-fixture.html', import.meta.url).href, '_blank');
    if (host === null) throw new Error('Native history test requires an independent window');
    let releaseCreate!: () => void;
    const createHeld = new Promise<void>((resolve) => { releaseCreate = resolve; });
    try {
      await expect.poll(() => host.location.href.includes('native-history-fixture.html') && host.document.readyState === 'complete').toBe(true);
      host.history.replaceState({}, '', '/track/w1');
      const history = createBrowserHistory({ window: host });
      const receipts = createReadReceiptsKernel();
      const reply = receipts.reply;
      let creating = false;
      let areaReads = 0;
      receipts.reply = async (request) => {
        if (request.path === '/api/v1/areas' && request.method === 'POST') {
          creating = true;
          await createHeld;
        }
        return reply(request);
      };
      const router = setup('/track/w1', AREA.name, (request) => {
        if (request.path === '/api/v1/areas' && request.method === 'GET') areaReads++;
      }, receipts, history);
      try {
        await page.getByRole('button', { name: 'Open area Product', exact: true }).click();
        await page.getByRole('button', { name: 'New track', exact: true }).click();
        await expect.poll(() => router.state.location.pathname, { timeout: 5000 }).toBe('/area/c1/new');
        await page.getByRole('button', { name: 'Switch area, Product', exact: true }).click();
        await page.getByRole('menuitem', { name: 'New area', exact: true }).click();
        await page.getByRole('textbox', { name: /^Name/ }).fill('Research');
        await page.getByRole('button', { name: 'Create', exact: true }).click();
        await expect.poll(() => creating).toBe(true);
        const readsBeforeSuccess = areaReads;
        if (navigation === 'Back') host.history.back();
        else if (navigation === 'same-URL push') history.push(history.location.href);
        else history.replace(history.location.href);
        const destination = navigation === 'Back' ? '/area/c1' : '/area/c1/new';
        await expect.poll(() => router.state.status === 'idle' && router.state.location.pathname === destination).toBe(true);
        history.flush();
        const entry = history.location.state.__TSR_key;
        releaseCreate();
        await expect.element(page.getByRole('dialog', { name: 'New area', exact: true })).not.toBeInTheDocument();
        await expect.poll(() => areaReads).toBeGreaterThan(readsBeforeSuccess);
        expect(router.state.location.pathname).toBe(destination);
        expect(history.location.state.__TSR_key).toBe(entry);
        await router.navigate({ to: '/workspace' });
        await expect.element(page.getByRole('button', { name: 'Research', exact: true })).toBeVisible();
      } finally { releaseCreate(); cleanup(); history.destroy(); }
    } finally { releaseCreate(); host.close(); }
  });
});

describe('creating an Area before its list is available', () => {
  it('opens an editable created Area draft before either Area list read settles', async () => {
    await page.viewport(390, 844);
    let releaseReads!: () => void;
    const readsHeld = new Promise<void>((resolve) => { releaseReads = resolve; });
    const receipts = createReadReceiptsKernel();
    const reply = receipts.reply;
    let reads = 0;
    const created = { ...AREA, id: 'c3', name: 'Research', defaultCwd: '/srv/research' };
    receipts.reply = async (request) => {
      if (request.path === '/api/v1/areas' && request.method === 'GET') {
        reads++;
        await readsHeld;
        return { status: 200, statusText: 'OK', body: [AREA, created] };
      }
      if (request.path === '/api/v1/areas' && request.method === 'POST') {
        return { status: 201, statusText: 'Created', body: created };
      }
      return reply(request);
    };
    const router = setup('/', AREA.name, () => undefined, receipts);
    try {
      await page.getByRole('button', { name: 'Open workspace' }).click();
      await page.getByRole('button', { name: 'New area', exact: true }).click();
      await page.getByRole('textbox', { name: /^Name/ }).fill('Research');
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await expect.poll(() => router.state.location.pathname).toBe('/area/c3/new');
      await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
      await page.getByRole('button', { name: 'Switch area, Research', exact: true }).findElement();
      const composer = page.getByRole('combobox', { name: 'What this track should do' });
      await composer.fill('Keep this draft while Areas load');
      await expect.element(page.getByRole('status').getByText('Loading Area…')).toBeVisible();
      expect(page.getByRole('main').getByRole('alert').query()).toBeNull();
      await expect.element(page.getByRole('button', { name: 'Create track', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: 'Track options', exact: true }).click();
      const options = page.getByRole('dialog', { name: 'Track options', exact: true });
      await expect.element(options.getByRole('button', { name: /^Repo: research.*\(\/srv\/research\)$/ })).toBeVisible();
      await userEvent.keyboard('{Escape}');
      // Area creation does not expose a proactive template picker.
      await expect.element(page.getByRole('button', { name: /^Template:/ })).not.toBeInTheDocument();
      releaseReads();
      await expect.element(page.getByRole('button', { name: 'Create track', exact: true })).toBeEnabled();
      await expect.element(composer).toHaveTextContent('Keep this draft while Areas load');
    } finally {
      releaseReads();
    }
  });

  it('preserves the created draft through a failed list read and its retry', async () => {
    await page.viewport(390, 844);
    let releaseReads!: () => void;
    const readsHeld = new Promise<void>((resolve) => { releaseReads = resolve; });
    let failList = true;
    const requests: ApiRequest[] = [];
    const receipts = createReadReceiptsKernel();
    const reply = receipts.reply;
    receipts.reply = async (request) => {
      if (request.path === '/api/v1/areas' && request.method === 'GET') {
        await readsHeld;
        if (failList) return { status: 500, statusText: 'Error', body: { error: 'unavailable', code: 'internal' } };
      }
      return reply(request);
    };
    const router = setup('/', AREA.name, (request) => requests.push(request), receipts);
    try {
      await page.getByRole('button', { name: 'Open workspace' }).click();
      await page.getByRole('button', { name: 'New area', exact: true }).click();
      await page.getByRole('textbox', { name: /^Name/ }).fill('Research');
      await page.getByRole('button', { name: 'Create', exact: true }).click();
      await expect.poll(() => router.state.location.pathname).toBe('/area/c3/new');
      const composer = page.getByRole('combobox', { name: 'What this track should do' });
      await composer.fill('Keep my research plan');
      releaseReads();
      await expect.element(page.getByRole('main').getByRole('alert')).toBeVisible();
      await expect.element(composer).toHaveTextContent('Keep my research plan');
      await composer.fill('Keep my research plan after retry');
      await userEvent.keyboard('{Enter}');
      await expect.element(page.getByRole('button', { name: 'Create track', exact: true })).toBeDisabled();
      expect(requests.some(request => request.path === '/api/v1/tracks' && request.method === 'POST')).toBe(false);
      failList = false;
      await page.getByRole('main').getByRole('button', { name: 'Retry', exact: true }).click();
      await expect.element(page.getByRole('button', { name: 'Create track', exact: true })).toBeEnabled();
      await expect.element(composer).toHaveTextContent('Keep my research plan after retry');
      expect(page.getByRole('main').getByRole('alert').query()).toBeNull();
    } finally {
      releaseReads();
    }
  });
});
