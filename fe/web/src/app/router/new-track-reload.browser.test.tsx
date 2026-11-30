import '../../styles/entry.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { expect, it } from 'vitest';
import { page } from 'vitest/browser';
import type { ApiRequest, ApiTransportPort, ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { TRACK_CREATE_TEXT } from '../../../../core/domain/track.ts';
import { createStorageKey } from '../../../../core/keys/storage.ts';
import { prepareReportDocument } from '../../features/report/document/preparation.ts';
import emptyStyles from '../../ui/empty-state/empty-state.module.css';
import { CurrentUserScope } from '../auth/current-user.tsx';
import { ThemeProvider } from '../theme/public.tsx';
import { createAppRouter } from './public.tsx';
import { fixtureBootstrap, fixtureSession, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';
import { sessionItem, sessionPage } from './conversation-session-data.ts';
import { createMemoryStorage } from './share-reuse-fixture.ts';
import { bootTestCardRuntime } from './test-card-runtime.ts';

it.each([
  { mode: 'confirmed text', confirmed: true, withImage: false },
  { mode: 'confirmed image', confirmed: true, withImage: true },
  { mode: 'unconfirmed text', confirmed: false, withImage: false },
  { mode: 'unconfirmed image', confirmed: false, withImage: true },
])('recovers a $mode Track draft after reload', async ({ confirmed, withImage }) => {
  await page.viewport(1280, 800);
  const identity = { userId: 'new-track-reload', displayName: 'Owner', username: 'owner', expiresAtMs: 2000000000000, mode: 'owner', role: 'owner', sessionId: 'one' } as const;
  const area = { id: 'work', name: 'Work', color: '#5B8DEF', sortOrder: 1, kind: 'user', createdAtMs: 1, updatedAtMs: 1 };
  const draftKey = createStorageKey('track-create-v1', identity.userId, area.id);
  const track = fixtureTrack('confirmed', { areaId: area.id, title: 'Confirmed track', leadSessionId: 'planner' });
  const planner = fixtureSession('planner', track.id, { title: 'Planner', isLead: true, status: 'queued' });
  const message = 'Run after reload';
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const attachment = { id: `${'a'.repeat(64)}.png`, contentType: 'image/png' as const, size: bytes.length,
    url: `/api/v1/tracks/${track.id}/media/${'a'.repeat(64)}.png` };
  const userItem = withImage
    ? { ...sessionItem(planner.id, 1, '', 'user'), payload: { inputId: 'input-1', content: '', attachments: [attachment] } }
    : sessionItem(planner.id, 1, message, 'user');
  const requests: ApiRequest[] = [];
  let confirm!: () => void;
  const heldCreate = new Promise<void>((resolve) => { confirm = resolve; });
  const ok = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });
  const transport: ApiTransportPort = { async send(request) {
    requests.push(request);
    if (request.method === 'POST' && request.path === '/api/v1/tracks') {
      await heldCreate;
      if (!confirmed && (withImage || creates().length === 1)) throw new Error('Connection closed after commit.');
      return { status: 201, statusText: 'Created', body: fixtureSnapshot(track, [planner]) };
    }
    if (request.path.includes('/workspace-options')) return ok({ defaultId: 'direct', options: [{ id: 'direct', label: 'Direct folder', description: 'Use this folder' }] });
    if (request.path === '/api/v1/areas') return ok([area]);
    if (request.path.startsWith('/api/v1/bootstrap')) return ok(fixtureBootstrap(['codex']));
    if (request.path === '/api/v1/tracks/confirmed') return ok(fixtureSnapshot(track, [planner]));
    if (request.path.includes('/sessions/planner/items?')) {
      return ok(sessionPage(planner, request.path.includes('limit=60') ? [userItem] : []));
    }
    return ok([]);
  } };

  // Keep Vitest in the outer page while Chromium reloads the app's document.
  const frame = document.createElement('iframe');
  frame.title = 'Track creation';
  frame.width = '1280';
  frame.height = '800';
  const loaded = () => new Promise<void>((resolve) => { frame.addEventListener('load', () => resolve(), { once: true }); });
  const frameStorage = () => frame.contentWindow!.sessionStorage;
  const mount = () => {
    const doc = frame.contentDocument!;
    for (const style of document.head.querySelectorAll('style')) doc.head.append(style.cloneNode(true));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createAppRouter({
      client, transport, prepareReport: prepareReportDocument, cards: bootTestCardRuntime(),
      unauthorized: createUnauthorizedChannel({ enqueue: (task) => task() }),
      submittedStorage: frameStorage,
    });
    router.update({ history: createMemoryHistory({ initialEntries: ['/area/work/new'] }) });
    const view = render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <ThemeProvider storage={createMemoryStorage()}>
            <CurrentUserScope value={identity}><RouterProvider router={router} /></CurrentUserScope>
          </ThemeProvider>
        </QueryClientProvider>
      </StrictMode>,
      { container: doc.getElementById('root')! },
    );
    return { router, screen: within(doc.body), user: userEvent.setup({ document: doc }),
      dispose: () => { view.unmount(); client.clear(); } };
  };
  let app: ReturnType<typeof mount> | undefined;
  let observer: MutationObserver | undefined;
  const creates = () => requests.filter(({ method, path }) => method === 'POST' && path === '/api/v1/tracks');
  const initialLoad = loaded();
  frame.srcdoc = '<!doctype html><html lang="en"><body><div id="root"></div></body></html>';
  document.body.appendChild(frame);
  try {
    await initialLoad;
    const original = mount();
    app = original;
    const field = await original.screen.findByLabelText('What this track should do');
    if (!withImage) {
      await original.user.type(field, message);
    } else {
      const picker = frame.contentDocument!.querySelector<HTMLInputElement>('input[type="file"]')!;
      await original.user.upload(picker, new File([bytes], 'original.png', { type: 'image/png' }));
      await original.screen.findByRole('button', { name: 'Open Image 1' });
    }
    await original.user.click(original.screen.getByRole('button', { name: 'Create track' }));
    await waitFor(() => expect(creates()).toHaveLength(1));
    if (confirmed) {
      await original.user.click(original.screen.getByRole('button', { name: 'Go to Today' }));
      await waitFor(() => expect(original.screen.queryByLabelText('What this track should do')).toBeNull());
      confirm();
      await original.user.click(original.screen.getByRole('button', { name: 'New track in Work' }));
      await original.screen.findByRole('button', { name: 'Open track' });
    } else {
      confirm();
      await original.screen.findByText(TRACK_CREATE_TEXT.unknown);
      if (withImage) {
        // A route remount keeps the pending files in the same tab.
        await original.user.click(original.screen.getByRole('button', { name: 'Go to Today' }));
        await original.user.click(await original.screen.findByRole('button', { name: 'New track in Work' }));
        await original.screen.findByRole('button', { name: 'Open Image 1' });
        await original.user.click(await original.screen.findByRole('button', { name: 'Create track' }));
        await original.screen.findByText(TRACK_CREATE_TEXT.unknown);
        expect(creates()).toHaveLength(2);
        const [first, replay] = creates();
        expect(replay.headers).toEqual(first.headers);
        expect((replay.body as FormData).get('payload')).toBe((first.body as FormData).get('payload'));
        const file = (replay.body as FormData).get('attachments');
        if (!(file instanceof File)) throw new Error('Missing multipart image.');
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
      }
    }

    const previousDocument = frame.contentDocument;
    original.dispose();
    app = undefined;
    const reloaded = loaded();
    frame.contentWindow!.location.reload();
    await reloaded;
    expect(frame.contentDocument).not.toBe(previousDocument);
    const reloadedStorage = frameStorage();
    const persisted: unknown = JSON.parse(reloadedStorage.getItem(draftKey) ?? 'null');
    if (!confirmed && withImage) {
      expect(persisted).toMatchObject({ attachmentCount: 1 });
      app = mount();
      await app.screen.findByText(/reattach the images/i);
      const start = await app.screen.findByRole('button', { name: 'Start as a new track' });
      const field = () => app!.screen.getByLabelText('What this track should do');
      expect(field().getAttribute('contenteditable')).toBe('false');
      await app.user.click(start);
      await waitFor(() => expect(field().getAttribute('contenteditable')).toBe('true'));
      expect(reloadedStorage.getItem(draftKey)).toBeNull();
      expect(creates()).toHaveLength(2);
      return;
    }

    const doc = frame.contentDocument!;
    let sawLoading = false;
    let sawCard = false;
    const counts = new Set<number>();
    doc.addEventListener('animationstart', event => {
      if ((event.target as Element)?.textContent === 'Loading conversation…') sawLoading = true;
    });
    observer = new MutationObserver(() => {
      sawCard ||= Array.from(doc.querySelectorAll('[data-nc-drawer-scroll] h3')).some(
        heading => heading.parentElement?.parentElement?.classList.contains(emptyStyles.center),
      );
      const count = withImage
        ? doc.querySelectorAll('[data-nc-turn-attachments] img').length
        : doc.querySelectorAll('[data-nc-turn="you"]').length;
      if (count > 0 || counts.size > 0) counts.add(count);
    });
    observer.observe(doc.body, { childList: true, subtree: true });
    app = mount();
    if (confirmed) {
      expect(persisted).toMatchObject({ createdTrackId: track.id, attachmentCount: withImage ? 1 : 0 });
      await app.user.click(await app.screen.findByRole('button', { name: 'Open track' }));
      expect(creates()).toHaveLength(1);
    } else {
      expect(persisted).toMatchObject({ attachmentCount: 0, body: { prompt: message } });
      await app.screen.findByText(TRACK_CREATE_TEXT.unknown);
      await app.user.click(app.screen.getByRole('button', { name: 'Create track' }));
      await waitFor(() => expect(creates()).toHaveLength(2));
      const [first, replay] = creates();
      expect(replay.headers).toEqual(first.headers);
      expect(replay.body).toEqual(first.body);
    }
    const lead = await app.screen.findByRole('region', { name: 'Lead' });
    const expectInitial = async () => {
      if (!withImage) {
        await within(lead).findByText(message);
        return;
      }
      await waitFor(() => {
        const images = Array.from(lead.querySelectorAll('[data-nc-turn-attachments] img'));
        expect(images.map(image => image.getAttribute('src'))).toEqual([attachment.url]);
      });
    };
    await waitFor(() => expect(doc.querySelector('[data-nc-entry="human:input-1"]')).not.toBeNull());
    await expectInitial();
    expect(app.router.state.location.pathname).toMatch(/\/track\/confirmed$/);
    expect(reloadedStorage.getItem(draftKey)).toBeNull();
    const messages = requests.filter(({ method, path }) => method === 'POST' && path === '/api/v1/sessions/planner/messages');
    expect(messages).toEqual([]);
    expect([...counts]).toEqual([1]);
    expect(sawLoading).toBe(false);
    expect(sawCard).toBe(false);
  } finally {
    try {
      confirm();
      observer?.disconnect();
      app?.dispose();
      const storage = frameStorage();
      storage.removeItem(draftKey);
    } finally {
      frame.remove();
    }
  }
});
