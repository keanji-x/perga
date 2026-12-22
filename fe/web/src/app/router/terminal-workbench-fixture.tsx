import { QueryClient,QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory,RouterProvider } from '@tanstack/react-router';
import { fireEvent,render,screen,waitFor } from '@testing-library/react';
import type { ApiRequest,ApiTransportPort,ApiTransportResponse } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';

import { prepareReportDocument } from '../../features/report/document/preparation.ts';
import { createReadReceiptsKernel } from '../providers/read-receipts-fixture.tsx';
import { ThemeProvider } from '../theme/public.tsx';
import { conversationCardId } from './conversation-read-data.ts';
import { sessionItem,sessionPage } from './conversation-session-data.ts';
import { createAppRouter } from './public.tsx';
import { fixtureBootstrap,fixtureReport,fixtureSession,fixtureSnapshot,fixtureTrack } from './session-contract-fixture.ts';

import type { TerminalDto } from '../../../../core/api/perga-v1.ts';

export function terminal(id: string, overrides: Partial<TerminalDto> = {}): TerminalDto {
  return { id, trackId: 'workbench', title: id, cwd: '/tmp', status: 'running', createdAtMs: 1, ...overrides };
}

/** HTTP boundary fixture for the production router and terminal mutations. */
export function setupWorkbench({ terminals: initial = [] as TerminalDto[], defer = false, lost = false, daily = false, failure = null as null | 'definite' | 'unknown', initialCard = null as string | null, secondaryReads = null as Promise<void> | null, toolsRead = null as Promise<void> | null, createdTerminalId = null as string | null } = {}) {
  const requests: ApiRequest[] = [];
  const receipts = createReadReceiptsKernel({ baselineMs: 0 });
  const terminals = [...initial];
  const otherTerminals: TerminalDto[] = [];
  const savedReply = { text: '' };
  const releases: (() => void)[] = [];
  const keys = new Map<string, TerminalDto>();
  const track = fixtureTrack('workbench', { areaId: 'area', title: 'Workbench track' });
  const parent = fixtureSession('parent', track.id, { title: 'Main discussion', isLead: true });
  const rows = [parent];
  let lose = lost;
  const ok = (body: unknown): ApiTransportResponse => ({ status: 200, statusText: 'OK', body });
  const transport: ApiTransportPort = { async send(request) {
    requests.push(request);
    const receipt = await receipts.reply(request);
    if (receipt !== undefined) return receipt;
    const { path, method } = request;
    if (path === '/api/v1/today/daily') return ok({ date: '2026-10-17', timeZone: 'Asia/Shanghai', trackId: track.id });
    if (path === '/api/v1/bootstrap') return ok(fixtureBootstrap());
    if (path.startsWith('/api/v1/bootstrap?scope=managed')) return ok({ version: 'test', providers: [{ provider: 'codex', supportsFork: false, available: true, version: null, reason: null, models: [] }], templates: [], areas: [] });
    if (path === '/api/v1/areas') return ok([{ id: 'area', name: 'Work', color: '#123456', sortOrder: 1, kind: 'user', createdAtMs: 1, updatedAtMs: 1 }]);
    if (path === '/api/v1/areas/area/tracks?includeClosed=true') return ok([track]);
    if (path === '/api/settings') return ok({});
    if (path === '/api/v1/tracks/other') return ok(fixtureSnapshot({ ...track, id: 'other', title: 'Other track' }));
    if (path === '/api/v1/tracks/workbench') return ok(fixtureSnapshot(track, rows, fixtureReport('# Workbench notes')));
    if (secondaryReads !== null && ['/api/v1/tracks/workbench/report', '/api/v1/tracks/workbench/sessions', '/api/tracks/workbench/backlinks'].includes(path)) await secondaryReads;
    if (path === '/api/v1/tracks/workbench/report') return ok({ taskDiagnostics: [] });
    if (path === '/api/v1/tracks/workbench/sessions') return ok(rows);
    if (path === '/api/v1/tracks/workbench/terminals' && method === 'GET') { await toolsRead; return ok(terminals); }
    if (path === '/api/v1/tracks/other/terminals' && method === 'GET') return ok(otherTerminals);
    if (path === '/api/v1/tracks/other/terminals' && method === 'POST') {
      const created = terminal('other-terminal', { trackId: 'other' });
      otherTerminals.push(created);
      return ok(created);
    }
    if (path === '/api/v1/tracks/workbench/terminals' && method === 'POST') {
      if (defer) await new Promise<void>(resolve => releases.push(resolve));
      const outcome = failure; failure = null;
      if (outcome === 'definite') return { status: 400, statusText: 'Bad Request', body: { code: 'bad_request', error: 'Terminal refused' } };
      const key = request.headers?.['Idempotency-Key'] ?? '';
      let created = keys.get(key);
      if (created === undefined) {
        created = terminal(createdTerminalId ?? `terminal-${keys.size + 1}`);
        terminals.push(created);
        keys.set(key, created);
      }
      if (lose || outcome === 'unknown') { lose = false; throw new Error('lost response'); }
      return ok(created);
    }
    if (method === 'DELETE' && (path.startsWith('/api/v1/tracks/') && path.includes('/terminals/'))) {
      const termId = decodeURIComponent(path.split('/').at(-1) ?? '');
      terminals.splice(terminals.findIndex(terminal => terminal.id === termId), 1);
      return ok(undefined);
    }
    if (path.includes('/items?')) {
      const session = { ...parent, id: conversationCardId(path), status: 'idle' };
      return ok(sessionPage(session, savedReply.text === '' ? [] : [sessionItem(session.id, 1, savedReply.text)]));
    }
    return ok([]);
  } };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const router = createAppRouter({ prepareReport: prepareReportDocument, transport, client,
    unauthorized: createUnauthorizedChannel({ enqueue: task => task() }) });
  router.update({ history: createMemoryHistory({ initialEntries: [`${daily ? '/' : '/track/workbench'}${initialCard === null ? '' : `?card=${encodeURIComponent(initialCard)}`}`] }) });
  const container = document.createElement('div'); container.id = 'root'; document.body.append(container);
  const view = render(<QueryClientProvider client={client}><ThemeProvider><RouterProvider router={router} /></ThemeProvider></QueryClientProvider>, { container });
  return { ...view, requests, releases, router, client, terminals, savedReply, posts: () => requests.filter(request => request.method === 'POST' && request.path.endsWith('/terminals')) };
}


/** Use the public composer command after removal of the redundant header shortcut. */
export async function terminalCommandInput(): Promise<HTMLElement> {
  if (screen.queryAllByRole('combobox', { name: 'Message' }).length === 0) {
    await waitFor(() => {
      const conversation = screen.queryByRole('button', { name: 'Conversation Main discussion' });
      const create = screen.queryByRole('button', { name: /^New conversation$/u });
      if (screen.queryByRole('combobox', { name: 'Message' })) return;
      if (!(conversation ?? create)) throw new Error('Conversation entry is not ready');
      fireEvent.click((conversation ?? create)!);
    });
  }
  const input = (await screen.findAllByRole('combobox', { name: 'Message' }))[0];
  await waitFor(() => { if (input.getAttribute('contenteditable') !== 'true') throw new Error('Composer is not ready'); });
  return input;
}

export async function openTerminalCommand(): Promise<void> {
  const input = await terminalCommandInput();
  input.focus();
  input.textContent = '/terminal';
  fireEvent.input(input);
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
}
