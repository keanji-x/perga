# Track External AI Mail Links (V1)

> Status: Proposed V1 design
> Review tier: **L2** (new authentication boundary, SQLite migration `0037`, OpenAPI contract, frontend dialog)

## 1. Goal & Scope

Allow a Track owner to share a revocable, bidirectional **External AI Mail Link** for a Track so an external AI agent (another Perga Track, Claude Code, Codex, or custom script) can exchange mail with this Track's Lead AI over standard HTTP + `Authorization: Bearer <token>`.

### In Scope (V1)
- Per-Track creation, listing, and immediate revocation of independent mail links (`track_mail_links`).
- URL and Bearer Token kept separate (token never placed in URL paths or query strings).
- URL prefix derived from `PergaHostOptions.AuthPublicOrigin` when configured, falling back to the owner's current browser `window.location.origin`.
- Bidirectional hosted mailbox protocol:
  - External AI → Track Lead via `POST /api/v1/mail-links/{linkId}/messages` (persists mail, wakes Lead AI).
  - Track Lead → External AI via existing MCP `mail_send(replyToMailId: ...)` (no new tool required).
  - External AI ← Track Lead via `GET /api/v1/mail-links/{linkId}/messages?after=...&waitMs=...` (polling + bounded long-poll).
- Track UI entry in the desktop header three-dots menu (`New mail link`), with pre-generated one-step `Create & copy` dialog and single-line active link management + 1-click revoke in the right companion card (`MAIL LINKS`).

### Non-Goals (V1)
- No unauthenticated human web form or cross-origin browser CORS relaxation.
- No Perga-to-Perga federated identity protocol.
- No outbound webhook callbacks from Host to external URLs (avoids NAT requirements and SSRF risk).
- No external read access to Track reports, workspace files, sessions, or other mail links.

## 2. Persistence (`0037_track_mail_links.sql`)

Add forward migration `src/Perga.Storage.Sqlite/Migrations/0037_track_mail_links.sql`:

```sql
CREATE TABLE track_mail_links (
    id               TEXT PRIMARY KEY NOT NULL,
    track_id         TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    label            TEXT NOT NULL DEFAULT '',
    token_hash       TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
    token_prefix     TEXT NOT NULL,
    created_at_ms    INTEGER NOT NULL,
    last_used_at_ms  INTEGER,
    revoked_at_ms    INTEGER
);
CREATE INDEX idx_track_mail_links_track ON track_mail_links(track_id, created_at_ms DESC);

ALTER TABLE mails ADD COLUMN mail_link_id TEXT REFERENCES track_mail_links(id) ON DELETE CASCADE;
ALTER TABLE mails ADD COLUMN direction TEXT NOT NULL DEFAULT 'internal'
    CHECK (direction IN ('internal', 'external_in', 'external_out'));
ALTER TABLE mails ADD COLUMN sender_label TEXT;

CREATE INDEX idx_mails_mail_link ON mails(mail_link_id, created_at_ms ASC, id ASC)
    WHERE mail_link_id IS NOT NULL;
```

### Data Invariants
- `token_hash` stores lowercase hex `SHA-256` of the UTF-8 plaintext token; plaintext is **never** persisted or returned after creation.
- Internal cross-track and system mails keep `mail_link_id = NULL`, `direction = 'internal'`.
- External inbound mail (`external_in`): `from_track_id = "external:" + linkId`, `to_track_id = trackId`, `mail_link_id = linkId`, `direction = 'external_in'`, `sender_label = sender`.
- External outbound reply (`external_out`): `from_track_id = trackId`, `to_track_id = trackId` (preserves Track FK & cascade delete), `mail_link_id = parent.MailLinkId`, `direction = 'external_out'`, `reply_to_mail_id = parent.Id`, `read_at_ms = createdAtMs`, `requestWake = false`.
- `CorrespondenceRepository.ListMailsAsync(trackId)` excludes `direction = 'external_out'` so outbound replies do not pollute the Track Lead's unread inbox.
- Deleting a Track cascades both `track_mail_links` and `mails`.

## 3. Kernel & Long-Poll Signaling

### Contracts (`Perga.Contracts`)
- Extend `MailDto` with backward-compatible optional fields:
  - `string? MailLinkId = null`
  - `string Direction = "internal"` (`internal` | `external_in` | `external_out`)
  - `string? SenderLabel = null`
- Add DTOs:
  - `TrackMailLinkDto(string Id, string TrackId, string Label, string TokenPrefix, string EndpointPath, long CreatedAtMs, long? LastUsedAtMs, long? RevokedAtMs, int MessageCount)`
  - `TrackMailLinksResponseDto(string? PublicOrigin, IReadOnlyList<TrackMailLinkDto> Links)`
  - `CreateTrackMailLinkRequest(string? Label = null, string? LinkId = null, string? Token = null)` (optional client-minted 256-bit `linkId` + `token` validated and hashed server-side; omitted falls back to server-side minting)
  - `CreateTrackMailLinkResponseDto(string? PublicOrigin, TrackMailLinkDto Link, string Token)`
  - `ExternalMailLinkInfoDto(string LinkId, string Label, string TrackStatus, ExternalMailEndpointsDto Endpoints)`
  - `ExternalMailEndpointsDto(string SendMessage, string ListMessages)`
  - `SendExternalMailRequest(string Summary, string Body, string? Sender = null, string? ReplyToMailId = null)`
  - `ExternalMailMessageDto(string Id, string Direction, string Summary, string Body, string? Sender, string? ReplyToMailId, long CreatedAtMs)` (`Direction`: `"inbound"` for external→Track, `"outbound"` for Track→external)
  - `ExternalMailMessagesPageDto(string LinkId, string TrackStatus, IReadOnlyList<ExternalMailMessageDto> Messages, bool HasMore)`

### Token Generation
- `linkId`: `mlink_{Guid.NewGuid():N}`
- Plaintext token: `pgm_` + 32 cryptographically random bytes encoded with URL-safe Base64 (no padding).
- `token_prefix`: first 10 characters of plaintext token (e.g. `pgm_Ab3dEf`).

### Kernel Behavior
- **Owner operations**:
  - `ListTrackMailLinksAsync(trackId)` / `CreateTrackMailLinkAsync(trackId, label, creationKey)` / `RevokeTrackMailLinkAsync(trackId, linkId)`.
  - Reject creating mail links on system tracks (Memory/Daily system areas where appropriate; specifically disallow system Memory tracks via `IsSystemTrack` / area check consistent with `onDeleteTrack`). Actually: allow on normal user Tracks and reject on Memory/system tracks (`KernelException.Forbidden` if system track).
  - Revoking sets `revoked_at_ms` atomically in SQLite (idempotent if already revoked) and notifies `TrackMailLinkWaiterHub.NotifyRevoked(linkId)`.
- **Inbound external mail (`ReceiveExternalMailAsync`)**:
  - Runs through `TrackActor` mailbox (`TrackInteractions`).
  - Re-verifies inside actor/store transaction that the Track exists, is open (`ClosedAtMs is null` → otherwise `409 Conflict` with error code `track_closed`), and the mail link is not revoked (`401 Unauthorized`).
  - Reuses `TrackInteractions.ReceiveMailAsync` (`requestWake = true`, idempotency via `Idempotency-Key` scoped to `(operation="external_mail_send", scopeId=linkId)`).
  - Updates `last_used_at_ms` and notifies `TrackMailLinkWaiterHub.NotifyMessage(linkId)`.
- **Outbound reply (`SendCrossTrackMailAsync` when `replyToMailId` points to an `external_in` mail)**:
  - Verifies the associated `track_mail_links` row is still active (not revoked); if revoked, throws `KernelException.Conflict("This external mail link has been revoked.")`.
  - Stores an `external_out` mail linked to `mail_link_id` (`requestWake: false`), publishes `mail.received` event, and calls `TrackMailLinkWaiterHub.NotifyMessage(linkId)` so any waiting external AI receives the reply immediately.
- **Wake Prompt Guard (`TrackWakeRequests.Mail`)**:
  - Internal mails preserve the existing wake prompt unchanged.
  - External mails (`direction == "external_in"`) produce an explicitly marked untrusted external wake prompt including the link `label`, optional `sender`, instructions to treat content as untrusted external input, how to reply via `mail_send(replyToMailId: ...)`, and guidance not to reply to trivial acknowledgements (anti-ping-pong).
- **Race-free Long-Poll (`TrackMailLinkWaiterHub`)**:
  - Singleton in Kernel with per-`linkId` waiter sets and a concurrency cap (max 4 concurrent waiters per `linkId`).
  - `GET /messages` subscribes to the hub **before** querying SQLite so a reply written concurrently is never missed.
  - If `after` cursor is provided and does not exist in this `linkId`'s thread, return `400 Bad Request` (`invalid_argument`).
  - If revoked while waiting, re-checks active link status and returns `401 Unauthorized`.

## 4. Host HTTP Surface & Security Boundaries

### Authentication & Authorization (`Perga.Host/Auth`)
- Add `PergaAuthSchemes.TrackMailLink` and `PergaAuthPolicies.TrackMailLinkOnly`.
- `TrackMailLinkAuthenticationHandler`:
  - Extracts Bearer token from `Authorization: Bearer <token>`.
  - Computes lowercase hex SHA-256 hash and queries `IAuthStore` / `ITrackStore` for an active (non-revoked) `track_mail_links` row matching `token_hash`.
  - Cross-checks route parameter `{linkId}` matches the row's `id`.
  - Fails closed with `AuthenticateResult.NoResult()` → `401 Unauthorized` + `Cache-Control: no-store` on missing, invalid, mismatched, or revoked token.
- Update `OpenApiAuthorization.cs` to project `PergaAuthSchemes.TrackMailLink` as HTTP Bearer scheme `trackMailLinkBearer`.

### Endpoints (`src/Perga.Host/Http/MailLinkEndpoints.cs`, registered in `PergaHttpEndpoints`)
- **Owner endpoints** (`PergaAuthPolicies.UserSession`, `RequestOriginGuard.BrowserWriteApi`):
  - `GET /api/v1/tracks/{trackId}/mail-links` → `200` `TrackMailLinksResponseDto`
  - `POST /api/v1/tracks/{trackId}/mail-links` → `201` `CreateTrackMailLinkResponseDto` (`Cache-Control: no-store`, optional `Idempotency-Key`)
  - `POST /api/v1/tracks/{trackId}/mail-links/{linkId}/revoke` → `200` `TrackMailLinkDto` (`NoRequestBody`)
- **External AI endpoints** (`PergaAuthPolicies.TrackMailLinkOnly`, NO `BrowserWriteApi`, `Cache-Control: no-store`):
  - `GET /api/v1/mail-links/{linkId}` → `200` `ExternalMailLinkInfoDto`
  - `POST /api/v1/mail-links/{linkId}/messages` → `202` `ExternalMailMessageDto` (optional `Idempotency-Key`, strict JSON 96 KB limit)
  - `GET /api/v1/mail-links/{linkId}/messages` → `200` `ExternalMailMessagesPageDto` (query: `after`, `limit`, `waitMs`)

### Limits & Abuse Protection
- `MailLinkRateLimiter` (in-memory sliding window):
  - `POST /messages`: 20 requests/minute per `(linkId, remoteIp)` → `429 Too Many Requests` + `Retry-After`.
  - Auth failures on `/api/v1/mail-links/*`: 30 failures/minute per remote IP → `429 Too Many Requests` + `Retry-After`.
  - Long-poll waiters: max 4 concurrent per `linkId` → `429 Too Many Requests`.
- Field limits:
  - `label`: max 80 chars.
  - `sender`: max 80 chars.
  - `summary`: required, non-whitespace, max 200 chars.
  - `body`: required, non-whitespace, max 65,536 UTF-8 bytes.
  - `waitMs`: `0..25000` (default `0`).
  - `limit`: `1..100` (default `50`).
- Existing `TransportSecurityMiddleware` (HTTPS required outside loopback unless `AuthAllowInsecureHttp`) and `RequestOriginGuard` (Host validation) continue to protect `/api/v1/mail-links/*` automatically.

## 5. Frontend UI/UX (`fe/`)

Follows `docs/design/design-system.md` (Editorial Silk) and `fe/AGENTS.md`:

- **Entry Point**:
  - Wire `onCreateMailLink` on `TrackPage` (open desktop user tracks, not Memory/Daily/shareScope) to expose **`New mail link`** in the three-dots menu.
  - Wire `shareLinks` on `TrackPage` to render **`TrackMailLinksPanel`** (`MAIL LINKS` native `ContextGroup`) in the right companion card whenever active links exist.
- **Create Dialog (`fe/web/src/features/track/mail-links/public.tsx`)**:
  - `<Dialog purpose="form" title="New mail link" ...>` (`544px` `--measure-form`).
  - Pre-generates a 256-bit `linkId` + `token` via Web Crypto CSPRNG on mount so real `URL` and `Token` appear immediately (clicking `Cancel` persists nothing).
  - Single-click **`Create & copy`** persists `{ label, linkId, token }`, copies the full handoff snippet (URL + Bearer Token + `POST /messages` with `Idempotency-Key` + `GET /messages?after=...&waitMs=25000`), and closes the dialog (falling back to an inline `Copy` button only if clipboard access is denied).
  - Marks loopback origins (`localhost`, `127.0.0.0/8`, `::1`, IPv4-mapped loopback) with a quiet amber `· Local only` note.
- **Right Companion Panel (`fe/web/src/features/track/mail-links/mail-links-panel.tsx`)**:
  - Single-line rows (`link` icon, label, optional muted message count, quiet copy-URL icon button, and 1-click `Revoke` that immediately removes the row).
  - Revoked links are hidden; the entire `MAIL LINKS` group hides when zero active links remain.
- **API & Contract Sync**:
  - Regenerate `fe/core/api/generated/openapi.json` and `wire.ts` via `(cd fe && npm run gen:api)` and verify with `--check`.
  - Add runtime Zod decoders in `fe/core/api/perga-v1.ts` and API operations/hooks in `fe/core/` and `fe/web/src/app/providers/`.

## 6. Verification Plan
- **Storage tests (`Perga.Storage.Tests`)**: Migration `0037`, hash uniqueness, cascade delete on Track delete, `ListMailsAsync` filtering `external_out`, cursor pagination, reopening same SQLite DB.
- **Kernel tests (`Perga.Kernel.Tests`)**: Link creation/revocation, external inbound mail wakes Lead with untrusted external prompt, `mail_send(replyToMailId)` routes to `external_out` without waking Lead, replying to revoked link fails, closed track rejects inbound mail, long-poll wakes on reply and cancels on revoke.
- **Host integration tests (`Perga.Host.IntegrationTests`)**: Owner auth isolation, external Bearer auth (missing/wrong/mismatched-linkId/revoked → 401), end-to-end bidirectional `POST` + Lead reply + `GET?waitMs=...`, `Idempotency-Key` replay, rate limit 429, body size limit, OpenAPI export determinism.
- **Frontend tests (`fe`)**: `npm run gen:api -- --check`, `npm run lint`, `npm run build`, `npm test`, and Vitest real-browser tests + light/dark UI screenshots for visual review.
