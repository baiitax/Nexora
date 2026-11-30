# Phase 03 — Entitlement Catalogue

Compile-time mirror: `src/lib/saas/entitlements/catalogue.ts`.
DB mirror: `entitlement_definitions` (seeded by 063; the verifier checks
existence and kind parity). Application code references `ENTITLEMENT_KEYS.*`
constants, never raw strings.

## The 11 keys

| Key | Kind | Unit | Meaning / enforcement |
|---|---|---|---|
| `whatsapp.connections.max` | limit | connections | Max live WhatsApp connections. *Creation path does not exist yet — see limitations.* |
| `team.seats.max` | limit | seats | Max active org members + pending invitations. Gated in invite creation. |
| `contacts.max` | limit | contacts | Max stored contacts. Gated (server) in public API; pre-flight in UI. |
| `messages.outbound.monthly` | limit | messages | Outbound WhatsApp messages per UTC month. Gated at every Meta-send entry. |
| `broadcasts.monthly` | limit | broadcasts | Broadcast campaigns per UTC month. Metered in public API (v1); dashboard fan-out is metered per recipient instead. |
| `ai.credits.monthly` | limit | credits | AI credits per UTC month. 1 generation = 1 credit (fixture policy — see open decisions). |
| `automations.active.max` | limit | automations | Max concurrently-`is_active` automations. Gated on create-with-active and on activation. |
| `api.calls.monthly` | limit | calls | Authenticated `/api/v1` calls per UTC month. Gated in `requireApiKey`. |
| `api.access` | capability | — | Whether `/api/v1` may be called at all. Gated in `requireApiKey`. |
| `ai.enabled` | capability | — | Whether AI features may run. Gated in draft/playground/auto-reply. |
| `flows.enabled` | capability | — | Whether Flows may be created/activated. Gated in create + activate. |

## Fixture plans (NOT a commercial offer)

| | fixture_starter | fixture_growth | fixture_scale |
|---|---|---|---|
| connections | 1 | 3 | ∞ (null) |
| seats | 3 | 10 | ∞ |
| contacts | 500 | 5 000 | ∞ |
| messages/mo | 1 000 | 10 000 | ∞ |
| broadcasts/mo | 2 | 20 | ∞ |
| AI credits/mo | 100 | 1 000 | ∞ |
| active automations | 3 | 20 | ∞ |
| API calls/mo | 1 000 | 10 000 | ∞ |
| api.access | false | true | true |
| ai.enabled | true | true | true |
| flows.enabled | false | true | true |

All seeded `is_fixture = true`, prices 0.00 USD, status active. **Replace
with an approved commercial catalog and unflag before any sale.**
Unlimited is expressed as JSON `{"limit": null}`, never as a huge number.

## Overrides

- Win over plan values; consulted after the in-flight subscription.
- `reason` is mandatory; `expires_at` optional; revoke instead of delete.
- At most one active override per (org, key) — enforced by a partial unique index.
- Override writes require platform-admin (service role) — no org-admin INSERT grant.

## Default-deny matrix

| Scenario | Resolution |
|---|---|
| In-flight subscription + plan row | Plan value (or override) |
| In-flight + plan row missing that key | deny (`source: 'missing'`) |
| In-flight + malformed value JSON | deny (`source: 'invalid'`) |
| No subscription / only suspended/canceled/expired | denyAllValue |
| Trialing subscription | Plan value of the trialed plan |

## How to add a key

1. `063`-style new migration: `INSERT INTO entitlement_definitions` (+ plan_entitlements seeds if desired).
2. Add to `catalogue.ts` (`ENTITLEMENT_KEYS` + `ENTITLEMENT_KINDS`).
3. Extend `verify-phase03.mjs` key list.
4. Wire the enforcement point (see enforcement-points.md).
