import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { FOLLOW_INSTALLATION_DEFAULT, type ConversationAttachment, type ModelSelection } from '../../../../core/domain/conversation.ts';
import type { MultipartFile } from '../../../../core/api/multipart.ts';
import { permissionModeAfterProviderChange } from '../../../../core/domain/planner-permission-mode.ts';
import type { AgentProvider } from '../../../../core/domain/presentation-types.ts';
import { providerAccount } from '../../../../core/domain/provider-presentation.ts';
import type { Area } from '../../../../core/domain/area.ts';
import { type NewTrackBody, TRACK_CREATE_TEXT } from '../../../../core/domain/track.ts';
import type { NewTrackFormState } from '../../features/area/new-track/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { mintIdempotencyKey } from '../providers/idempotency-key.ts';
import { TRACK_CREATE_DRAFTS_KEY } from '../../../../core/keys/storage.ts';
import { useCurrentUser } from '../auth/current-user.tsx';

/** The original JSON payload and files are bound to one Idempotency-Key. */
export type TrackCreationRequest = Readonly<{
  body: NewTrackBody;
  key: string;
  attachmentCount: number;
  attachments?: readonly MultipartFile[];
  /** Display text saved by the previous two-step flow, outside its submitted body. */
  legacyMessage?: string;
}>;

type SubmittedTrackDraft = Readonly<{ request: TrackCreationRequest; createdTrackId: string | null }>;

export type NewTrackDraftArea = Pick<Area, 'id' | 'name' | 'defaultCwd' | 'executionTargetId'> & Readonly<{
  defaultTemplateId?: string | null;
}>;

export type NewTrackSession = Readonly<{
  area: NewTrackDraftArea;
  form: NewTrackFormState | null;
  attachments?: readonly ConversationAttachment[];
  attachmentError?: string | null;
  /** The selected Planner backend. A fresh draft with no selection resolves its default against target availability. */
  provider: AgentProvider | null;
  permissionMode: string | null;
  /** A selection from `provider`'s catalog; set together with `provider` by one pick. */
  model: ModelSelection;
  key: string;
  creating: boolean;
  request: TrackCreationRequest | null;
  createdTrackId: string | null;
  error: string | null;
  canRetryAsNewTrack: boolean;
}>;

function createDraftStore(submittedStorage?: () => Storage, userId?: string) {
  const keyOf = (areaId: string) => `${TRACK_CREATE_DRAFTS_KEY}:${encodeURIComponent(userId ?? '')}:${encodeURIComponent(areaId)}`;
  const readSubmittedDraft = (areaId: string): SubmittedTrackDraft | null => {
    if (submittedStorage === undefined || !userId) return null;
    try {
      const value: unknown = JSON.parse(submittedStorage().getItem(keyOf(areaId)) ?? 'null');
      if (typeof value !== 'object' || value === null) return null;
      const { key, body, attachmentCount = 0, createdTrackId, message } = value as Partial<TrackCreationRequest> & {
        createdTrackId?: unknown; message?: unknown;
      };
      if (typeof key !== 'string' || body?.areaId !== areaId
        || typeof attachmentCount !== 'number' || !Number.isSafeInteger(attachmentCount) || attachmentCount < 0) return null;
      return {
        request: {
          key, body, attachmentCount,
          ...(typeof message === 'string' ? { legacyMessage: message } : {}),
        },
        createdTrackId: typeof createdTrackId === 'string' && createdTrackId.trim() !== '' ? createdTrackId : null,
      };
    } catch {
      return null;
    }
  };
  const remember = (areaId: string, request: TrackCreationRequest | null, createdTrackId: string | null) => {
    if (submittedStorage === undefined || !userId) return;
    try {
      const storage = submittedStorage();
      if (request === null) storage.removeItem(keyOf(areaId));
      else {
        const serializable = {
          body: request.body,
          key: request.key,
          attachmentCount: request.attachmentCount,
          ...(request.legacyMessage === undefined ? {} : { message: request.legacyMessage }),
          ...(createdTrackId === null ? {} : { createdTrackId }),
        };
        storage.setItem(keyOf(areaId), JSON.stringify(serializable));
      }
    } catch { /* The in-memory draft still owns this attempt. */ }
  };
  const revokeUnused = (previous: NewTrackSession, next: NewTrackSession | null) => {
    if (previous.attachments === next?.attachments) return;
    const retained = new Set(next?.attachments?.map(item => item.url));
    for (const item of previous.attachments ?? []) {
      if (item.file !== undefined && !retained.has(item.url)) URL.revokeObjectURL(item.url);
    }
  };
  const drafts = new Map<string, NewTrackSession>();
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    get: (areaId: string) => drafts.get(areaId) ?? null,
    ensure: (area: Area) => {
      if (drafts.has(area.id)) return;
      const { request, createdTrackId } = readSubmittedDraft(area.id) ?? { request: null, createdTrackId: null };
      const missingImages = createdTrackId === null && request !== null
        && request.attachmentCount > 0 && request.attachments === undefined;
      drafts.set(area.id, {
        area: {
          id: area.id,
          name: area.name,
          defaultCwd: area.defaultCwd,
          executionTargetId: area.executionTargetId,
          defaultTemplateId: area.defaultTemplateId,
        },
        form: request === null ? null : {
          message: request.body.prompt ?? request.legacyMessage ?? '',
          cwd: request.body.cwd ?? '', isolation: (request.body.workspaceDriver === 'direct' ? 'none' : 'worktree'),
          workspaceOptionId: request.body.workspaceOptionId ?? undefined,
          executionTargetId: request.body.executionTargetId ?? undefined,
        },
        provider: request?.body.provider ?? null,
        permissionMode: request?.body.permissionMode ?? null,
        model: request === null ? FOLLOW_INSTALLATION_DEFAULT : {
          model: request.body.model ?? null, reasoning_effort: request.body.reasoningEffort ?? null,
        },
        key: request?.key ?? mintIdempotencyKey(), creating: false, request, createdTrackId,
        error: missingImages ? 'The track creation is unconfirmed. Reattach the images to start a new track.'
          : request === null || createdTrackId !== null ? null : TRACK_CREATE_TEXT.unknown,
        canRetryAsNewTrack: missingImages,
      });
      notify();
    },
    update: (areaId: string, patch: Partial<NewTrackSession>) => {
      const current = drafts.get(areaId);
      if (current === undefined) return;
      const nextPermissionMode = patch.permissionMode !== undefined ? patch.permissionMode
        : patch.provider != null && current.provider !== null
          ? permissionModeAfterProviderChange(current.provider, patch.provider, current.permissionMode)
          : current.permissionMode;
      const request = patch.request === undefined ? current.request : patch.request;
      const createdTrackId = request === null ? null
        : patch.createdTrackId === undefined ? (request === current.request ? current.createdTrackId : null) : patch.createdTrackId;
      const nextSession = { ...current, ...patch, permissionMode: nextPermissionMode, request, createdTrackId };
      if (request === null && nextSession.provider && providerAccount(nextSession.provider).account !== null
        && (current.form?.executionTargetId ?? current.area.executionTargetId ?? 'local')
          !== (nextSession.form?.executionTargetId ?? nextSession.area.executionTargetId ?? 'local')) {
        nextSession.provider = null;
        nextSession.model = FOLLOW_INSTALLATION_DEFAULT;
        nextSession.permissionMode = null;
      }
      drafts.set(areaId, nextSession);
      revokeUnused(current, nextSession);
      if (patch.createdTrackId !== undefined || patch.request !== undefined) remember(areaId, request, createdTrackId);
      notify();
    },
    forget: (areaId: string) => {
      const current = drafts.get(areaId);
      drafts.delete(areaId);
      if (current !== undefined) revokeUnused(current, null);
      remember(areaId, null, null);
      notify();
    },
    dispose: () => {
      for (const session of drafts.values()) revokeUnused(session, null);
      drafts.clear();
    },
  };
}

const DraftContext = createContext<ReturnType<typeof createDraftStore> | null>(null);

/** One tab's unfinished intentions; route navigation never clears them. */
export function NewTrackDraftProvider({ children, submittedStorage }: {
  children: ReactNode; submittedStorage?: () => Storage;
}) {
  const userId = useCurrentUser()?.userId;
  const [store] = useState(() => createDraftStore(submittedStorage, userId));
  useEffect(() => () => store.dispose(), [store]);
  return <DraftContext.Provider value={store}>{children}</DraftContext.Provider>;
}

function useDraftStore() {
  const store = useContext(DraftContext);
  if (store === null) throw new Error('NewTrackDraftProvider is required');
  return store;
}

/** Read a retained intention for presentation; it never proves live Area membership. */
export function useNewTrackDraftArea(areaId: string | undefined): NewTrackDraftArea | undefined {
  const store = useDraftStore();
  return useSyncExternalStore(store.subscribe, () => areaId === undefined ? undefined : store.get(areaId)?.area);
}

/** Seed the existing draft from a confirmed create response before entering its route. */
export function usePrepareNewTrack(): (area: Area) => void {
  return useDraftStore().ensure;
}

export function useNewTrackSession(areaId: string, area: Area | undefined) {
  const store = useDraftStore();
  const session = useSyncExternalStore(store.subscribe, () => store.get(areaId));
  useEffect(() => { if (area !== undefined) store.ensure(area); }, [area, store]);
  return { store, session };
}
