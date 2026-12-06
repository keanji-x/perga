import '../../../styles/entry.css';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { TrackMailLinkDto } from '../../../../../core/api/generated/wire.ts';
import type { DraftMailLink } from '../../../../../core/domain/track-mail-links.ts';
import type { DialogOrigin } from '../../../ui/dialog/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { TrackPage } from '../page/public.tsx';
import { track } from '../page/test-fixtures.tsx';
import { NewMailLinkDialog, TrackMailLinksPanel } from './public.tsx';

const draft: DraftMailLink = Object.freeze({
  linkId: 'mlink_c1f8a290b4d54e6fa7b8c9d0e1f2a3b4',
  token: 'pgm_9K3xR7pL2vQ8mN4wY6zB1cF5hJ0sT2uV8aD4eG6kM',
  endpointPath: '/api/v1/mail-links/mlink_c1f8a290b4d54e6fa7b8c9d0e1f2a3b4',
});
const publicOrigin = 'https://perga.example';
const exampleLink = Object.freeze({
  id: draft.linkId, trackId: 'project', label: 'Research partner',
  endpointPath: draft.endpointPath, tokenPrefix: draft.token.slice(0, 10),
  createdAtMs: 1796480000000, lastUsedAtMs: null, revokedAtMs: null, messageCount: 0,
} satisfies TrackMailLinkDto);

function renderMailLinks({
  closed = false, origin = publicOrigin, existing = false, createResponse,
}: { closed?: boolean; origin?: string | null; existing?: boolean; createResponse?: Promise<void> } = {}) {
  const createLink = vi.fn();
  const revokeLink = vi.fn();
  function Harness() {
    const [dialogOrigin, setDialogOrigin] = useState<DialogOrigin>();
    const [links, setLinks] = useState<TrackMailLinkDto[]>(existing ? [exampleLink] : []);
    const [createPending, setCreatePending] = useState(false);
    const panel = (
      <TrackMailLinksPanel
        data={{ publicOrigin: origin, links }}
        revoke={{
          pending: false,
          submit: linkId => {
            revokeLink(linkId);
            setLinks(current => current.map(link => link.id === linkId ? { ...link, revokedAtMs: 1796482000000 } : link));
          },
        }}
      />
    );
    return <>
      <TrackPage track={track({ title: 'Project evidence', closedAt: closed ? 1796481000000 : null })}
        terminals={[]} tasks={[]} existingSessionIds={new Set()} mobilePanelObscured={false}
        canCloseTrack={!closed} canReopenTrack={closed}
        onDeleteTrack={vi.fn()}
        shareLinks={panel}
        onCreateMailLink={closed ? undefined : setDialogOrigin} />
      {dialogOrigin !== undefined && <NewMailLinkDialog origin={dialogOrigin} publicOrigin={origin} initialDraft={draft}
        onClose={() => setDialogOrigin(undefined)}
        create={{ pending: createPending, submit: (label, readDraft, onCreated) => {
          const submitted = readDraft();
          createLink(label, submitted.linkId, submitted.token);
          const finish = () => {
            const link = { ...exampleLink, id: submitted.linkId, label };
            setLinks([link]);
            onCreated({ publicOrigin: origin, link, token: submitted.token });
            setCreatePending(false);
          };
          if (createResponse === undefined) {
            finish();
            return;
          }
          setCreatePending(true);
          void createResponse.then(finish);
        } }} />}
    </>;
  }
  render(<Harness />);
  return { createLink, revokeLink };
}

const trackMenu = () => page.getByRole('button', { name: /^Track actions for / });
const mailDialog = () => page.getByRole('dialog', { name: 'New mail link' });

async function openCreateDialog() {
  await trackMenu().click();
  await page.getByRole('menuitem', { name: 'New mail link', exact: true }).click();
  await expect.element(mailDialog()).toBeVisible();
  return mailDialog();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('pre-generates URL & token on open, persists + copies + closes in one click, and lists active links on one line', async () => {
  await page.viewport(1280, 900);
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const { createLink } = renderMailLinks();

  expect(page.getByRole('region', { name: 'Mail links' }).query()).toBeNull();
  expect(page.getByRole('button', { name: 'Share', exact: true }).query()).toBeNull();

  const dialog = await openCreateDialog();
  const endpoint = publicOrigin + draft.endpointPath;
  await expect.element(dialog.getByText(endpoint, { exact: true })).toBeVisible();
  await expect.element(dialog.getByText(draft.token, { exact: true })).toBeVisible();
  await expect.element(dialog.getByText('Token shown once', { exact: true })).toBeVisible();
  expect(dialog.element().querySelector('kbd')).toBeNull();

  await dialog.getByRole('textbox', { name: 'Label (optional)' }).fill('Research partner');
  await dialog.getByRole('button', { name: 'Create & copy', exact: true }).click();

  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(trackMenu()).toHaveFocus();
  expect(createLink).toHaveBeenCalledExactlyOnceWith('Research partner', draft.linkId, draft.token);

  const snippet = copy.mock.calls[0]?.[0];
  expect(snippet).toContain(endpoint);
  expect(snippet).toContain(draft.token);
  expect(snippet).toContain('Authorization: Bearer');
  expect(snippet).toContain('Idempotency-Key');

  const panel = page.getByRole('region', { name: 'Mail links' });
  await expect.element(panel.getByText('Research partner', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Copy URL for Research partner' }).click();
  expect(copy).toHaveBeenLastCalledWith(endpoint);
});

it('does not persist anything when Cancel is clicked', async () => {
  await page.viewport(1280, 900);
  const { createLink } = renderMailLinks();
  const dialog = await openCreateDialog();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(createLink).not.toHaveBeenCalled();
  expect(page.getByRole('region', { name: 'Mail links' }).query()).toBeNull();
});

it('keeps the dialog open while creating and falls back to Copy if clipboard fails', async () => {
  await page.viewport(1280, 900);
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce();
  let completeCreate!: () => void;
  const createResponse = new Promise<void>(resolve => { completeCreate = resolve; });
  renderMailLinks({ createResponse });
  const dialog = await openCreateDialog();
  await dialog.getByRole('button', { name: 'Create & copy', exact: true }).click();
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).toBeVisible();

  await act(() => {
    completeCreate();
    return createResponse;
  });
  await expect.element(dialog.getByText('Link created, but clipboard access failed. Copy it below.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(copy).toHaveBeenCalledTimes(2);
});

it('uses the browser origin if the Host has no public origin and marks a loopback link', async () => {
  await page.viewport(1280, 900);
  renderMailLinks({ origin: null });
  const dialog = await openCreateDialog();
  await expect.element(dialog.getByText(window.location.origin + draft.endpointPath, { exact: true })).toBeVisible();
  await expect.element(dialog.getByText('· Local only', { exact: true })).toBeVisible();
});

it('revokes on a single click in the right card and immediately removes the link', async () => {
  await page.viewport(1280, 900);
  const { revokeLink } = renderMailLinks({ existing: true });
  const panel = page.getByRole('region', { name: 'Mail links' });
  await expect.element(panel.getByText('Research partner', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Revoke Research partner', exact: true }).click();
  expect(revokeLink).toHaveBeenCalledExactlyOnceWith(exampleLink.id);
  await expect.element(panel).not.toBeInTheDocument();
});

it('hides New mail link in the menu on a closed Track while keeping active links revocable in the right card', async () => {
  await page.viewport(1280, 900);
  const { revokeLink } = renderMailLinks({ closed: true, existing: true });
  await trackMenu().click();
  expect(page.getByRole('menuitem', { name: 'New mail link', exact: true }).query()).toBeNull();
  await userEvent.keyboard('{Escape}');
  const panel = page.getByRole('region', { name: 'Mail links' });
  await panel.getByRole('button', { name: 'Revoke Research partner', exact: true }).click();
  expect(revokeLink).toHaveBeenCalledExactlyOnceWith(exampleLink.id);
  await expect.element(panel).not.toBeInTheDocument();
});
