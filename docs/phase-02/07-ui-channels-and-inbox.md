# Phase 02 — UI: channels overview + inbox channel filter

Scope discipline: this phase ships **read-only operator visibility** +
**list filtering**, not provisioning. Two surfaces, no new routes.

## Settings → Channels (`?tab=channels`)

- New `channels` section in the settings rail (icon `RadioTower`,
  workspace group) — resolved from `?tab=channels` (aliases:
  `connections`). Deep-linkable like every other section.
- New `src/components/settings/whatsapp-connections.tsx`
  (`WhatsAppConnections`) — master/detail layout.
  - **List**: every connection from `whatsapp_connections_safe` for the
    active org (members may read it — no secrets), status dot
    (`active` emerald / `degraded` amber / `pending|connecting` sky /
    `reauthorization_required` orange / `disconnected|failed` red /
    `draft` muted), label, display number, verified name.
  - **Detail** (right pane): id, status, phone/WABA ids, verified name,
    `registered_at` / `subscribed_apps_at`, token expiry, consecutive
    failures, mirror-media flag, created/updated. Below it, the latest
    `whatsapp_connection_health` row when one exists (state, checked-at,
    latency, quality rating, messaging limit, `last_error`) or
    "No health check recorded yet".
  - Refresh button re-fetches on demand. Empty state points to the
    WhatsApp tab. Loading/error states handled. Zero mutations —
    connecting/rotating numbers is future work.
- `messages/{en,ko,pt,es}.json`: new `Settings.channels.*` keys.

## Inbox (`?connection=<id>`)

- `ConversationList` gained an optional `connectionFilter` +
  `onConnectionFilterChange`. The parent (inbox page) reads
  `searchParams.get('connection')`, owns the URL (`router.replace`,
  preserving `?c` / `?filter`), and passes both down.
- Filter applied client-side in the existing `filtered` memo against
  `Conversation.connection_id` (typed `connection_id?: string | null`).
- **Channel picker** (DropdownMenu next to the status filter) renders
  only when `connections.length > 1` **or** a `connection` param is set —
  single-channel installs see no extra chrome. Options: All channels +
  one per connection with status dot, label, number. Changing it
  rewrites the URL param.
- Connections fed from `whatsapp_connections_safe` (label + number only).
- `CONVERSATION_SELECT` is `*` — `connection_id` arrives without a query
  change.
- Inbox "WhatsApp not connected" banner now also checks the safe view
  (live connections first, legacy config fallback) — teammates of the
  admin who saved the config see the right state.

## Types

`src/types/index.ts`: `Conversation.connection_id?`,
`WhatsAppConnectionSafe`, `WhatsAppConnectionHealth`.

## Known UI boundaries

- No channel provisioning screens, no token rotation, no delete/disconnect
  — deliberately; those are the next phase's API work.
- The rail label "Channels" is hardcoded English like the other
  `SECTION_META` labels; panel copy is fully translated (4 locales).
