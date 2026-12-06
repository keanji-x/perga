import '../../styles/entry.css';
import { act, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import { invalidationPlanFor } from '../../../../core/events/invalidation-plan.ts';
import { applyEventEffects } from '../events/query-invalidation-adapter.ts';
import { sessionInput, sessionItem, sessionPage, sessionReply } from './conversation-session-data.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { renderMemoryShortcutFixture } from './memory-shortcut-fixture.ts';
import { fixtureBootstrap, fixtureReport, fixtureSession, fixtureSnapshot, fixtureTrack, fixtureWidgetReport } from './session-contract-fixture.ts';

afterEach(async () => { cleanup(); await page.viewport(1280, 800); });

it.each([
  [1440, 900],
  [390, 844],
] as const)('triggers Save to memory from the open Lead conversation header (%ix%i)', async (width, height) => {
  await page.viewport(width, height);
  const { requests } = renderMemoryShortcutFixture();
  expect(page.getByRole('button', { name: 'Save to memory' }).query()).toBeNull();
  if (width < 900) await page.getByRole('textbox', { name: 'Chat message' }).click();
  else await page.getByRole('button', { name: 'Conversation Review Track' }).click();
  await expect.element(page.getByRole('button', { name: 'Close conversation' })).toBeVisible();
  const saveButton = page.getByRole('button', { name: 'Save to memory' });
  const heading = page.getByRole('heading', { name: 'Review Track', level: 2 });
  const actionsButton = page.getByRole('button', { name: 'Session actions' });
  expect(saveButton.element().querySelector('svg')?.classList.contains('lucide-notebook-pen')).toBe(true);
  expect(saveButton.element().getBoundingClientRect().right).toBeLessThanOrEqual(heading.element().getBoundingClientRect().left);
  expect(heading.element().getBoundingClientRect().right).toBeLessThanOrEqual(actionsButton.element().getBoundingClientRect().left);
  await saveButton.click();
  await expect.poll(() => requests.some(request => request.path === '/api/v1/sessions/project-lead/messages')).toBe(true);
  const message = requests.find(request => request.path === '/api/v1/sessions/project-lead/messages');
  expect(message?.method).toBe('POST');
  expect(message?.body).toHaveProperty('content', expect.stringContaining('scope: "area" for project-specific takeaways and scope: "global" for cross-project preferences'));
});

it.each([
  [false, 'project', 'Area', '/area/project-area/memory'],
  [true, 'daily', 'Global', '/memory'],
] as const)('saves a closed Track from the conversation header (Today: %s)', async (today, trackId, scope, destination) => {
  await page.viewport(1440, 900);
  const { requests, router } = renderMemoryShortcutFixture({ closed: true, today, hasTurns: today });
  if (!today) await page.getByRole('button', { name: 'Conversation Review Track' }).click();
  await page.getByRole('button', { name: 'Save to memory' }).click();
  await expect.element(page.getByText(`Sent to ${scope} Memory Planner`)).toBeVisible();
  expect(requests.find(request => request.path === '/api/v1/memory/distill')).toMatchObject({
    method: 'POST', body: { trackId },
  });
  await page.getByRole('button', { name: 'Open memory' }).click();
  await expect.poll(() => router.state.location.pathname).toBe(destination);
});

const longBody = 'Long review paragraph. '.repeat(150) + 'Full body ends here.';
const provenanceTrack = 'trk_review_7b1ed2f1cbec';
const updatedAtMs = Date.UTC(2026, 10, 24, 0, 30);
const longTitle = 'Long '.repeat(15) + 'title';
const longKey = 'review-' + 'x'.repeat(57);

function renderMemory(initial = '/area/project-area/memory') {
  const report = fixtureWidgetReport([
    { title: 'Always Pinned', use: 'builtin:memory', view: 'pinned' },
    { title: 'Notes & Topics', use: 'builtin:memory', view: 'topics' },
  ]);
  let updated = false;
  const fixture = renderDailyFixture({ initial, reply: request => {
    if (request.path === `/api/v1/tracks/${provenanceTrack}`) {
      return sessionReply(fixtureSnapshot(fixtureTrack(provenanceTrack, { areaId: 'project-area', title: 'Original review' }), [],
        fixtureReport('# Review evidence\n\nOriginal review notes.')));
    }
    const global = request.path.includes('/global/') || request.path.includes('trk_global') || request.path.includes('ses_global');
    const scope = global ? 'global' : 'area';
    const areaId = global ? null : 'project-area';
    const trackId = `trk_${scope}`;
    const lead = fixtureSession(`ses_${scope}`, trackId, { isLead: true, title: 'Lead' });
    if (request.path === `/api/v1/memory/${global ? 'global' : 'areas/project-area'}/track`) {
      return sessionReply({ scopeKey: global ? 'global' : `area:${areaId}`, areaId, trackId, leadSessionId: lead.id });
    }
    if (request.path === `/api/v1/tracks/${trackId}`) {
      return sessionReply(fixtureSnapshot(fixtureTrack(trackId, {
        areaId: 'sys_memory', title: global ? 'Global Memory' : 'Project Memory', leadSessionId: lead.id,
        templateId: 'memory', templateTitle: 'Memory', templateHeaderView: { metrics: [
          { label: 'Pinned', value: global ? '54 B / 820 B' : '40 B / 1.2 KB' },
          { label: 'Entries', value: '103' },
          ...(!global ? [{ label: 'Global Inherited', value: '1' }] : []),
        ] },
      }), [lead], report));
    }
    if (request.path === `/api/v1/tracks/${trackId}/views`) {
      const meta = { summary: 'Separate summary', sources: ['Review handbook'], updatedAtMs };
      return sessionReply({ templateId: 'memory', views: {
        pinned: { kind: 'pinned', entries: [
          { ...meta, ref: `${scope}/releases`, title: 'Release checklist', body: '## Subheading\n\nRun **smoke tests** before tagging.' },
          { ...meta, ref: `${scope}/runbook`, title: 'Runbook', summary: 'Follow all steps in the runbook.',
            body: 'Follow all steps in the runbook.' },
        ] },
        topics: { kind: 'topics', entries: Array.from({ length: 101 }, (_, index) => ({
          ...meta, ref: `${scope}/${index === 2 ? longKey : `review-${index}`}`,
          title: index === 2 ? longTitle : `Review cadence ${index}`,
          sources: index === 100 ? [...meta.sources, provenanceTrack] : meta.sources,
          body: index === 100
            ? longBody + '\n\n<img src=x onerror=alert(1)> [unsafe](javascript:alert(1)) [handbook](https://example.com/review)' +
              ` [Review evidence link](perga://track/${provenanceTrack})` +
              '\n\n| Stage | Status |\n|---|---|\n| Review | **Ready** |\n\n> Review the checklist before tagging.' +
              (updated ? '\n\nUpdated note from disk.' : '')
            : '## Subheading\n\nUse the **review checklist**.',
        })) },
      }, widgets: {}, flow: { rev: 0, nodes: [], archived: [] } });
    }
    if (request.path.startsWith(`/api/v1/sessions/${lead.id}/items?`)) {
      return sessionReply(sessionPage(lead, [sessionItem(lead.id, 1, 'See @`memory:global` before release.', 'user')]));
    }
    if (request.method === 'POST' && request.path === `/api/v1/sessions/${lead.id}/messages`) {
      return sessionReply(sessionInput(lead.id));
    }
    if (request.path.startsWith('/api/v1/memory/mentions?areaId=project-area&')) {
      return sessionReply([
        { scope: 'area', key: 'releases', ref: 'area/releases', title: 'Release checklist', summary: null, pinned: true },
        { scope: 'global', key: 'writing', ref: 'global/writing', title: 'Writing preferences', summary: null, pinned: false },
      ].map(entry => ({ ...entry, insert: `@\`memory:${entry.ref}\`` })));
    }
    return undefined;
  } });
  return { ...fixture, update: () => { updated = true; } };
}

it.each([
  ['/area/project-area/memory', 'Project Memory', '40 B / 1.2 KB', 'area/releases'],
  ['/memory', 'Global Memory', '54 B / 820 B', 'global/releases'],
])('renders %s with native report widgets and no note editing controls', async (path, title, budget, reference) => {
  await page.viewport(1440, 900);
  renderMemory(path);
  await expect.element(page.getByRole('heading', { name: title })).toBeVisible();
  const protocol = page.getByRole('region', { name: 'Template protocol' });
  await expect.element(protocol.getByText(budget)).toBeVisible();
  const report = page.getByRole('region', { name: 'Track report' });
  const date = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(updatedAtMs);
  const body = report.getByText('smoke tests', { exact: true });
  await expect.element(body).toBeVisible();
  const pinned = body.element().closest('article');
  expect(pinned?.querySelector('h3')?.textContent).toBe('Release checklist');
  expect(pinned?.querySelector('code')?.textContent).toBe(reference);
  expect(pinned?.querySelector('footer')?.textContent).toContain('Review handbook');
  expect(pinned?.textContent).toContain('Separate summary');
  expect(pinned?.querySelector('time')?.dateTime).toBe(date);
  expect(report.getByText('Follow all steps in the runbook.', { exact: true }).all()).toHaveLength(1);
  expect(report.element().querySelectorAll('iframe')).toHaveLength(0);
  expect(report.element().querySelectorAll('details')).toHaveLength(101);
  expect(report.element().querySelectorAll('details[open]')).toHaveLength(0);
  expect(report.getByText('Full body ends here.', { exact: false }).query()).toBeNull();

  const search = report.getByRole('searchbox', { name: 'Filter notes and topics' });
  await search.fill('unknown note');
  await expect.element(report.getByText('No matching notes or topics.')).toBeVisible();
  await search.fill('Review cadence 100');
  await expect.element(report.getByRole('heading', { name: 'Review cadence 100' })).toBeVisible();
  expect(report.element().querySelectorAll('details')).toHaveLength(1);
  expect(report.getByText('Full body ends here.', { exact: false }).query()).toBeNull();
  await report.getByRole('heading', { name: 'Review cadence 100' }).click();
  await expect.element(report.getByRole('cell', { name: 'Ready' })).toBeVisible();
  const topic = report.element().querySelector('details[open]');
  expect(topic?.textContent).toContain(longBody);
  expect(topic?.querySelector('blockquote')?.textContent).toBe('Review the checklist before tagging.');
  expect(topic?.querySelectorAll('img, script, a[href^="javascript:"]')).toHaveLength(0);
  await expect.element(report.getByRole('button', { name: 'Review evidence link' })).toBeVisible();
  await expect.element(report.getByRole('button', { name: `Open Track ${provenanceTrack}` })).toHaveTextContent('trk_review_7…cbec');
  expect(report.getByRole('alert').query()).toBeNull();
  expect(report.getByRole('heading', { name: 'Maintenance Flow' }).query()).toBeNull();
  expect(report.getByRole('button', { name: /edit|delete/i }).query()).toBeNull();
});

it.each(['Review evidence link', `Open Track ${provenanceTrack}`])('previews a handbook and navigates from the topic via %s', async (label) => {
  await page.viewport(1440, 900);
  const { router } = renderMemory();
  await page.getByRole('searchbox', { name: 'Filter notes and topics' }).fill('Review cadence 100');
  await page.getByRole('heading', { name: 'Review cadence 100' }).click();
  await page.getByRole('button', { name: 'handbook' }).click();
  const external = page.getByRole('link', { name: /Open in new tab/ });
  await expect.element(external).toHaveAttribute('href', 'https://example.com/review');
  await expect.element(external).toHaveAttribute('rel', 'noopener noreferrer');
  await userEvent.keyboard('{Escape}');
  await page.getByRole('button', { name: label }).click();
  await expect.poll(() => router.state.location.pathname).toBe(`/track/${provenanceTrack}`);
  await expect.element(page.getByRole('heading', { name: 'Review evidence' })).toBeVisible();
});

it('keeps an open topic and its filter through a live Memory update', async () => {
  await page.viewport(1440, 900);
  const { client, update } = renderMemory();
  const search = page.getByRole('searchbox', { name: 'Filter notes and topics' });
  await search.fill('Review cadence 100');
  await page.getByRole('heading', { name: 'Review cadence 100' }).click();
  await expect.element(page.getByRole('cell', { name: 'Ready' })).toBeVisible();
  update();
  const plan = invalidationPlanFor({ ev: 'memory.updated', data: { scope: 'area', areaId: 'project-area', trackId: 'trk_area' } });
  act(() => applyEventEffects(client, [{ type: 'invalidate', keys: plan.invalidate }]));
  const note = page.getByText('Updated note from disk.');
  await expect.element(note).toBeVisible();
  expect(note.element().closest('details')?.open).toBe(true);
  await expect.element(search).toHaveValue('Review cadence 100');
});

async function quoteMemoryParagraph(paragraph: Element) {
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  fireEvent.mouseUp(paragraph);
  await page.getByRole('button', { name: 'Comment' }).click();
}

async function quoteMemoryTopic(title: string) {
  const heading = page.getByRole('heading', { name: title, exact: true });
  await heading.click();
  const details = heading.element().closest('details')!;
  await expect.poll(() => details.querySelector('p')?.textContent).toBe('Use the review checklist.');
  await quoteMemoryParagraph(details.querySelector('p')!);
}

it.each([
  ['Release checklist', 'area/releases', 'smoke tests', 'Run smoke tests before tagging.'],
  ['Review cadence 0', 'area/review-0', 'review checklist', 'Use the review checklist.'],
])('uses the title and ref of %s when quoting under a Markdown subheading', async (title, ref, selectionText, quote) => {
  await page.viewport(1440, 900);
  renderMemory();
  if (ref === 'area/review-0') await page.getByRole('heading', { name: title, exact: true }).click();
  const text = page.getByText(selectionText, { exact: true });
  await expect.element(text).toBeVisible();
  await quoteMemoryParagraph(text.element().closest('p')!);

  const planner = page.getByRole('complementary');
  await expect.element(planner.getByRole('combobox', { name: 'Message' })).toBeVisible();
  await expect.element(planner.getByTitle(`${title} · ${ref}: ${quote}`)).toBeVisible();
  await expect.element(planner.getByRole('button', { name: 'Send quote' })).toBeEnabled();
});

it('keeps the full canonical Memory ref in the Composer and the sent quote', async () => {
  await page.viewport(1440, 900);
  const { requests } = renderMemory();
  await page.getByRole('searchbox', { name: 'Filter notes and topics' }).fill(longKey);
  await quoteMemoryTopic(longTitle);

  const heading = `Long Long Long Long Long Long Long… · area/${longKey}`;
  const planner = page.getByRole('complementary');
  await expect.element(planner.getByTitle(`${heading}: Use the review checklist.`)).toBeVisible();
  await planner.getByRole('button', { name: 'Send quote' }).click();
  await expect.poll(() => requests.find(request => request.path === '/api/v1/sessions/ses_area/messages')?.body)
    .toMatchObject({ content: `> [${heading} · #topics](perga://track/trk_area#topics) "Use the review checklist."` });
});

it('keeps and sends identical excerpts from two different Memory topics', async () => {
  await page.viewport(1440, 900);
  const { requests } = renderMemory();
  const headings = ['Review cadence 0 · area/review-0', 'Review cadence 1 · area/review-1'];
  await quoteMemoryTopic('Review cadence 0');
  await quoteMemoryTopic('Review cadence 1');

  const planner = page.getByRole('complementary');
  for (const heading of headings) {
    await expect.element(planner.getByTitle(`${heading}: Use the review checklist.`)).toBeVisible();
  }
  await planner.getByRole('button', { name: 'Send quote' }).click();
  await expect.poll(() => requests.find(request => request.path === '/api/v1/sessions/ses_area/messages')?.body)
    .toMatchObject({
      content: headings.map(heading => `> [${heading} · #topics](perga://track/trk_area#topics) "Use the review checklist."`).join('\n'),
    });
});

it('leaves Comment closed when selecting text in the topic filter', async () => {
  await page.viewport(1440, 900);
  renderMemory();
  const filter = page.getByRole('searchbox', { name: 'Filter notes and topics' });
  await filter.fill('Review cadence');
  const input = filter.element() as HTMLInputElement;
  input.select();
  fireEvent.mouseUp(input);
  expect(input.selectionStart).toBe(0);
  expect(input.selectionEnd).toBe('Review cadence'.length);
  expect(page.getByRole('button', { name: 'Comment', exact: true }).query()).toBeNull();
});

it('uses the right-side Planner panel with Area and Global Memory mentions', async () => {
  await page.viewport(1440, 900);
  const { requests } = renderMemory();
  const planner = page.getByRole('complementary').getByRole('button', { name: 'Conversation Project Memory' });
  await expect.element(planner).toBeVisible();
  expect(requests.filter(request => request.path === '/api/v1/memory/areas/project-area/track').map(request => request.method)).toEqual(['POST']);
  await planner.click();
  const field = page.getByRole('combobox', { name: 'Message' });
  await expect.element(field).toBeVisible();
  await field.click();
  await userEvent.keyboard('@');
  const picker = page.getByRole('listbox', { name: 'Mention' });
  await picker.getByRole('option', { name: /^Memory/ }).click();
  await expect.poll(() => picker.getByRole('option').all().map(option => option.element().textContent?.trim()))
    .toEqual([expect.stringMatching(/^Release checklist/), expect.stringMatching(/^Writing preferences/)]);
  await picker.getByRole('option', { name: /^Release checklist/ }).click();
  await expect.element(field.getByText('Area · releases')).toBeVisible();
  await page.getByRole('link', { name: 'Global Memory', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Global Memory' })).toBeVisible();
});

it('opens a native mobile outline anchor on the Area Memory URL', async () => {
  await page.viewport(390, 844);
  const { router } = renderMemory('/area/project-area/memory?panel=outline');
  await expect.element(page.getByRole('heading', { name: 'Outline', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Notes & Topics/ }).click();
  await expect.poll(() => router.state.location.href).toBe('/area/project-area/memory#topics-heading-h1');
});

it('switches provider on an empty Memory session before the first input', async () => {
  await page.viewport(1440, 900);
  const bootstrap = fixtureBootstrap(['codex', 'claude'], ['gpt-5']);
  bootstrap.providers[1] = { ...bootstrap.providers[1], models: ['sonnet'] };
  const report = fixtureWidgetReport([
    { title: 'Always Pinned', use: 'builtin:memory', view: 'pinned' },
  ]);
  let lead = fixtureSession('ses_global', 'trk_global', { isLead: true, title: 'Lead', provider: 'codex' });
  const { requests } = renderDailyFixture({
    initial: '/memory',
    reply: (request) => {
      if (request.path.startsWith('/api/v1/bootstrap')) return sessionReply(bootstrap);
      if (request.path === '/api/v1/memory/global/track') {
        return sessionReply({ scopeKey: 'global', areaId: null, trackId: 'trk_global', leadSessionId: lead.id });
      }
      if (request.path === '/api/v1/tracks/trk_global') {
        return sessionReply(fixtureSnapshot(fixtureTrack('trk_global', {
          areaId: 'sys_memory', title: 'Global Memory', leadSessionId: lead.id, templateId: 'memory', templateTitle: 'Memory',
        }), [lead], report));
      }
      if (request.path === '/api/v1/tracks/trk_global/views') {
        return sessionReply({ templateId: 'memory', views: { pinned: { kind: 'pinned', entries: [] } }, widgets: {}, flow: { rev: 0, nodes: [], archived: [] } });
      }
      if (request.path.startsWith('/api/v1/sessions/ses_global/items?')) {
        return sessionReply(sessionPage(lead, []));
      }
      if (request.method === 'PATCH' && request.path === '/api/v1/sessions/ses_global') {
        const body = request.body as { provider?: string; model?: string | null; reasoningEffort?: string | null };
        lead = {
          ...lead,
          provider: body.provider ?? lead.provider,
          model: body.model ?? null,
          reasoningEffort: body.reasoningEffort ?? null,
        };
        return sessionReply(lead);
      }
      return undefined;
    },
  });

  await page.getByRole('complementary').getByRole('button', { name: 'Conversation Global Memory' }).click();
  const trigger = page.getByRole('button', { name: /^Model: Codex/ });
  await expect.element(trigger).toBeVisible();
  await trigger.click();
  await page.getByRole('group', { name: 'Providers' }).getByRole('radio', { name: 'Claude' }).click();
  await page.getByRole('group', { name: 'Models' }).getByRole('radio', { name: 'sonnet', exact: true }).click();

  await expect.poll(() => requests.filter(r => r.method === 'PATCH' && r.path === '/api/v1/sessions/ses_global').map(r => r.body))
    .toEqual([{ provider: 'claude', model: 'sonnet', reasoningEffort: null }]);
  await expect.element(page.getByRole('button', { name: 'Model: Claude sonnet', exact: true })).toBeVisible();
});
