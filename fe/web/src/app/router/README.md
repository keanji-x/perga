# app/router

Code-based TanStack Router. `createRouteTree` and `createAppRouter` build the tree
with injected transport and QueryClient. The production basepath is `/`, matching
Vite and the PWA manifest. No legacy mount or compatibility redirect is installed.

| Path | Surface |
| --- | --- |
| `/` | Today daily Track and calendar |
| `/area/$areaId/new` | New Track in the selected Area |
| `/track/$trackId` | Track report, inventory and conversations |
| `/settings` | Settings landing page |
| `/settings/appearance` | Theme and appearance |
| `/settings/shortcuts` | Local keyboard shortcut customization |
| `/settings/planners` | Planner configuration |
| `/settings/account` | Account and local setup |
| `/settings/about` | Build and Host information |

The index loader primes areas; the workspace's Track queries remain lazy so one
slow Area cannot block the route commit. Area is a sidebar disclosure group,
not a separate page. `useGo` owns application navigation and root-path links.

`track-route.tsx` and `track-route-body.tsx` compose the Track feature and
conversation panel. Conversation pane/action/initial-send modules carry their
specific assembly responsibilities. The route wires terminal creation to the
Track terminal workbench and composes file navigation through `useTrackFileViewer`.
Business rules and generic UI primitives stay below app.

Router tests inject controlled transports and exercise real route trees,
including confirmed Track identity across reload, execution-target isolation,
conversation liveness and accessible panel navigation.
