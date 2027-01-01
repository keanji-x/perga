import { createDraftBackOwner,DraftBackLifecycle,type DraftBackContext } from './draft-back-owner.tsx';
// Code-based TanStack Router setup, built inside a factory so a test can inject the
// transport and QueryClient; also the composition point for route-owned surfaces.

import type { QueryClient } from '@tanstack/react-query';
import type { TrackAggregateSnapshotDto } from '../../../../core/api/perga-v1.ts';
import {
createRootRouteWithContext,createRoute,createRouter,
useLocation,
type AnyRoute
} from '@tanstack/react-router';
import type { ReportPreparationPort } from '../../features/report/document/preparation.ts';
import { ReplyCacheProvider } from '../../features/chat/thread/reply-cache.tsx';
import { TrackViewProvider } from './track-view-state.tsx';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import {
ConversationProvider
} from '../conversations/public.tsx';
import { useCurrentUser, useSignOut } from '../auth/current-user.tsx';
import { ReadReceiptsProvider } from '../providers/read-receipts.tsx';
import {
createRecentFileHistory,type RecentFileHistory,
} from '../providers/recent-files.ts';
import { createUiPreferences,UiPreferencesProvider,type UiPreferences } from '../providers/ui-preferences.tsx';
import { prefetchAreaList } from '../providers/workspace-queries.ts';
import { createShortcutStore, SHORTCUT_COMMANDS, ShortcutProvider, type ShortcutStore } from '../shortcuts/public.ts';
import { AppShell, AreaRoute, WorkspaceRoute } from '../shell/public.tsx';
import { MathCopy } from '../../ui/markdown/public.tsx';
import { useCompactViewport } from '../../ui/viewport/public.ts';
import { DailyTodayRoute } from './daily-planner.tsx';
import { useDocumentTitle } from './document-title.ts';
import { MemoryRoute } from './memory-route.tsx';
import { AppHistoryProvider } from './app-history.tsx';
import { MobileFocusRoute } from './mobile-focus-route.tsx';
import {
pathFor,useGo,useMobileFocusHomeLocation,useRouteParam,
validateTrackSearch,type TrackSearch
} from './navigation.ts';
import { NewTrackDraftProvider } from './new-track-drafts.tsx';
import { NewTrackRoute } from './new-track-route.tsx';

import { TrackRouteBody } from './track-route-body.tsx';
import { TrackRoute } from './track-route.tsx';
export const APP_BASEPATH = '/';

export type AppRouterDeps = Readonly<{
  basepath?: string;
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  client: QueryClient;

  prepareReport: ReportPreparationPort;
  recentFiles?: RecentFileHistory;
  uiPreferences?: UiPreferences;
  shortcuts?: ShortcutStore;
  submittedStorage?: () => Storage;
  shareScope?: unknown;
  onOwnerSetupComplete?: (() => void) | undefined;
}>;

function SettingsRoute() {
  useDocumentTitle('Settings');
  return null;
}

export function createRouteTree(deps: AppRouterDeps): AnyRoute {
  const { transport, unauthorized, client, prepareReport } = deps;
  const shareScope = deps.shareScope ?? null;
  const recentFiles = deps.recentFiles ?? createRecentFileHistory();
  const preferences = deps.uiPreferences ?? createUiPreferences();
  const shortcuts = deps.shortcuts ?? createShortcutStore({ catalog: SHORTCUT_COMMANDS });
  const renderMemoryTrack = (snapshot: TrackAggregateSnapshotDto, areaId: string | null, snapshotReady: boolean) =>
    <TrackRouteBody key={snapshot.track.id} snapshot={snapshot} snapshotReady={snapshotReady} memoryAreaId={areaId}
      trackPath={pathFor(areaId === null ? { name: 'memory' } : { name: 'area-memory', areaId })}
      showWorkspaceIsolation={false} workspaceWaiting={snapshot.workspacePreparation != null}
      prepareReport={prepareReport} transport={transport} unauthorized={unauthorized}
      recentFiles={recentFiles} />;
  const rootRoute = createRootRouteWithContext<DraftBackContext>()({ component: () => (
    <ShortcutProvider store={shortcuts}><UiPreferencesProvider preferences={preferences}><ReadReceiptsProvider transport={transport} unauthorized={unauthorized}>
      <MathCopy />
      <TrackViewProvider><DraftBackLifecycle><AppHistoryProvider><ShellRoute prepareReport={prepareReport} submittedStorage={deps.submittedStorage} transport={transport} unauthorized={unauthorized} shareScope={shareScope} onOwnerSetupComplete={deps.onOwnerSetupComplete} /></AppHistoryProvider></DraftBackLifecycle></TrackViewProvider>
    </ReadReceiptsProvider></UiPreferencesProvider></ShortcutProvider>
  ) });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    /** The index loader primes only the areas list; awaiting the area → tracks fan-out here would let one slow area block the route commit. */
    loader: () => prefetchAreaList(client, transport, unauthorized),
    validateSearch: (search: Record<string, unknown>) => ({
      day: typeof search.day === 'string' ? search.day : undefined,
      view: search.view === 'today' ? 'today' as const : undefined,
    }),
    component: function DailyRoute() {
      const compact = useCompactViewport();
      const focusHome = useMobileFocusHomeLocation();
      const showFocus = compact && focusHome;
      useDocumentTitle(showFocus ? 'Focus' : 'Today');
      const params = new URLSearchParams(useLocation({ select: (location) => location.searchStr }));
      const day = params.get('day') ?? undefined;
      const go = useGo();
      if (showFocus) {
        return <MobileFocusRoute transport={transport} unauthorized={unauthorized} shareScope={shareScope} />;
      }
      return <DailyTodayRoute transport={transport} unauthorized={unauthorized} selectedDate={day}
        onOpenTrack={(trackId) => go({ name: 'track', trackId })}
        onSelectDate={(nextDay) => go(nextDay === undefined && compact ? { name: 'today', view: 'today' } : { name: 'today', day: nextDay })}
        renderTrack={(detail, evidence, panelContent, intro, supervisor, center, snapshotReady) => <TrackRouteBody memoryAreaId={shareScope === null ? null : false} showWorkspaceIsolation={false} center={center} reportHeader={supervisor} reportEmpty={null} mobileReportIntro={intro} panelContent={panelContent} reportEvidence={evidence} key={detail.track.id} prepareReport={prepareReport} transport={transport} unauthorized={unauthorized}
          ownsTabTitle={false} snapshot={detail} snapshotReady={snapshotReady} recentFiles={recentFiles} />} />;
    },
  });

  const workspaceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workspace',
    component: WorkspaceRoute,
  });

  const areaRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/area/$areaId',
    component: AreaRoute,
  });

  const globalMemoryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/memory',
    validateSearch: validateTrackSearch,
    component: () => <MemoryRoute transport={transport} unauthorized={unauthorized} areaId={null} renderTrack={renderMemoryTrack} />,
  });

  const areaMemoryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/area/$areaId/memory',
    validateSearch: validateTrackSearch,
    component: function AreaMemoryRoute() {
      const areaId = useRouteParam('/area/');
      return areaId === undefined ? null : <MemoryRoute key={areaId} transport={transport} unauthorized={unauthorized} areaId={areaId} renderTrack={renderMemoryTrack} />;
    },
  });

  const newTrackRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/area/$areaId/new',
    component: () => <NewTrackRoute transport={transport} unauthorized={unauthorized} memoryEnabled={shareScope === null} />,
  });

  const trackRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/track/$trackId',
    validateSearch: (search: Record<string, unknown>): TrackSearch => validateTrackSearch(search),
    component: () => <TrackRoute
      memoryEnabled={shareScope === null}
      prepareReport={prepareReport}
      transport={transport}
      unauthorized={unauthorized}
      recentFiles={recentFiles}
    />,
  });

  /* Every settings route renders nothing: the URL is the state and `SettingsOverlay`
       is its view. A route component remounts on every navigation, which would replay
       the panel's entrance animation on every click. */
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    component: SettingsRoute,
  });

  const plannersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/planners',
    component: SettingsRoute,
  });

  const appearanceRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/appearance',
    component: SettingsRoute,
  });

  const shortcutsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/shortcuts',
    component: SettingsRoute,
  });

  const accountRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/account',
    component: SettingsRoute,
  });

  const aboutRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/about',
    component: SettingsRoute,
  });
  return rootRoute.addChildren([
    indexRoute, newTrackRoute, trackRoute, settingsRoute,
    plannersRoute, appearanceRoute, shortcutsRoute, accountRoute, aboutRoute,
    ...(shareScope === null ? [workspaceRoute, areaRoute, globalMemoryRoute, areaMemoryRoute] : []),
  ]);
}

export function createAppRouter(deps: AppRouterDeps) {
  const router = createRouter({
    routeTree: createRouteTree(deps),
    basepath: deps.basepath ?? APP_BASEPATH,
    defaultPreload: false,
    // Report arrivals reveal only after their current complete content commits.
    defaultHashScrollIntoView: false,
    // App scroll ports and report arrivals own scrolling, including POP to the
    // initial history entry (which has no navigation-time hash-scroll options).
    scrollRestoration: () => false,
  });
  router.update({ context: { draftBack: createDraftBackOwner(router) } });
  return router;
}

function ShellRoute({ prepareReport, transport, unauthorized, submittedStorage, shareScope, onOwnerSetupComplete }: Pick<
  AppRouterDeps, 'prepareReport' | 'transport' | 'unauthorized' | 'submittedStorage' | 'shareScope' | 'onOwnerSetupComplete'
>) {
  const go = useGo();
  const currentUser = useCurrentUser();
  const signOut = useSignOut();
  const local = currentUser?.mode === 'local';
  return (
    <ReplyCacheProvider><ConversationProvider><NewTrackDraftProvider submittedStorage={submittedStorage}>
      <AppShell prepareReport={prepareReport}
        shareScope={shareScope}
        transport={transport}
        unauthorized={unauthorized}
        onOpenSettings={() => go({ name: 'settings' })}
        onOpenPlugins={undefined}
        userLabel={currentUser?.displayName}
        onSignOut={!local && currentUser !== null && signOut !== null ? () => signOut(currentUser.sessionId) : undefined}
        onSetupAccount={local ? () => go({ name: 'settings-account' }) : undefined}
        onOwnerSetupComplete={onOwnerSetupComplete}
      />
    </NewTrackDraftProvider></ConversationProvider></ReplyCacheProvider>
  );
}
