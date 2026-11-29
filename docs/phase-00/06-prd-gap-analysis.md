# 06 — PRD ↔ WACRM Gap Analysis (module by module)

Legend: ✅ exists & usable · 🟡 partial/needs extension · ❌ absent · 🔧 structural rework

| PRD § | Requirement | WACRM reality | Gap | Phase |
|---|---|---|---|---|
| 2.1 / 5.1 | Org registration w/ type/country/currency/lang/timezone/industry | Personal account auto-created on signup; no org profile fields, no industry/timezone/currency (021 adds default currency) | 🟡 Add org profile + onboarding wizard | 01/08 |
| 4.1 | Platform Super/Support/Finance/Ops admins; least-privilege; audited support access | ❌ No platform plane at all | ❌ `platform_admins`, `audit_logs`, `support_access_grants`, `/platform` surface | 03 |
| 4.2 | Org roles: owner/admin/manager/sales/support/marketing/viewer/custom | owner/admin/agent/viewer (enum) | 🔧 Granular permissions + custom roles + departments | 01/05 |
| 4.3 | Multi-org membership + switching | Single membership; org switch impossible | 🔧 `account_memberships`, active-org context, cache purge | 01 |
| 4.4 | Granular resource permissions (`contacts.read`…) | Hardcoded capability classes in RLS | 🔧 `permissions`/`role_permissions` + `has_permission()` | 01/05 |
| 5.2 | Org switching w/ realtime re-init | N/A | 🔧 Same as above | 01 |
| 5.3 | Org settings (hours, working days, retention, notifications, locale) | Partial: profile, currency; no hours/retention/locale suite | 🟡 Settings expansion | 05/08 |
| 5.4 | Departments + multi-department membership + assignment rules | ❌ None | ❌ `departments`, `department_memberships`, rules engine | 05 |
| 5.5 | Invitations (existing/new users, departments, never eject from other orgs) | Link invites (hashed, expiring, single-use); role assign; no departments | 🟡 Add dept assignment + email-addressed invites | 01/05 |
| 6.1–6.3 | Contacts CRUD/search/filter/tags/notes/history/import/export | ✅ Full (notes, tags, custom fields, CSV import, dedup RPC, assignment) | 🟡 LP fields (lifecycle, owner assignment semantics, source) | 05 |
| 6.2 | Customisable lifecycle stages (8 default) | ❌ No lifecycle_stage on contacts | 🟡 Add column + customisation | 05 |
| 6.4 | Dedup (phone/email/unique fields; confirm-merge) | ✅ Phone-based (migrations 022/036/040); merge UI? partial | 🟡 Email + confirmation merge UX | 05 |
| 6.5 | Custom fields typed (text/number/currency/date/bool/select…) | ✅ Core types (text/longtext/number/date/select/url/email/phone) + options JSONB | 🟡 Currency/boolean/multi-select parity | 05 |
| 6.7 | Segments (dynamic/static) for campaigns | 🟡 Broadcast audience = manual selection/filter, not saved segments | 🟡 `segments` table + evaluator | 05/10 |
| 7.1 | Channels: WhatsApp now; email/SMS/chat later | WhatsApp only; architecture is CAPI-specific but adapters foreshadowed | 🟡 Channel abstraction in Phase 02 design (`channel_type` on conversations/messages) | 02 |
| 7.2 | 3-pane inbox (filters/list/timeline+composer) | ✅ Full desktop 3-pane + mobile single-column | 🟡 Assign to me/Unassigned/Teams filters Polish | 08 |
| 7.3 | Statuses open/pending/resolved/archived + timestamped audit | ✅ open/pending/resolved (+archive flag?) — status events partially present | 🟡 Append `conversation_events` history | 02 |
| 7.4 | Assignment: manual/team/round-robin/load-based/rule-based | Manual + agent assignment; no RR/load/rules | 🟡 Assignment rule engine | 05 |
| 7.5 | Collaboration: notes, transfer, tags, reopen | ✅ Inbox collaboration exists | 🟡 Transfer + audit | 05 |
| 7.6 | Composer w/ media/docs/audio/video/templates/interactive/reactions | ✅ All present incl. reactions, voice notes (opus-recorder), interactive | ✅ (validate size/format rules — keep) | ✅ |
| 7.7 | 24h window indicator + template gating | 🟡 Composer enforces window-ish rules (verify) | 🟡 Explicit eligibility UI | 08 |
| 7.8 | Conversation search (name/phone/content/agent/date/status/tags) | ✅ Search exists (content search server-side) | 🟡 Respect dept restrictions post-§4.4 | 01/05 |
| 7.9 | Inbox analytics (FRT, resolution, per-agent/channel) | ✅ `dashboard` RPCs (059) partial | 🟡 Extend w/ per-channel FRT/resolution | 14/08 |
| 8.1–8.3 | **Multiple WhatsApp connections per org** | ❌ `UNIQUE(account_id)` on `whatsapp_config` | 🔧 `whatsapp_connections` + FK propagation | 02 |
| 8.4 | Meta Embedded Signup | ❌ Not implemented (manual token entry) | 🔧 Spike + Meta App Review | 02 |
| 8.5 | Persist-then-ack + queue; no sync AI in webhook | ❌ In-request `after()`, maxDuration 60 | 🔧 Webhook events table + drain worker | 02 |
| 8.6–8.7 | Outbound flow w/ entitlement + rate limit + idempotent job; status history | ✅ Send + idempotent outbound; ❌ no entitlement/rate limit; 🟡 status precedence but not append-only history | 🟡/🔧 Phases 02–04 | 02/04 |
| 8.8 | Connection health monitoring + warnings | ✅ `phone-health` on-demand; ❌ periodic watcher + history table | 🟡 `channel_health_events` + cron probe | 02 |
| 8.9 | Connection-level Meta App config | 🟡 Signature list yes; app-scoped media upload no | 🔧 Per-connection app creds | 02 |
| 9.1–9.5 | Pipelines (multi), stages custom, deals, Kanban/table/forecast, cross-currency | ✅ Pipelines/stages/deals/Kanban (dnd-kit) | 🟡 Table/forecast views, probability, currency aggregation guard, FX source | 05 |
| 10 | Campaigns: templates, lifecycle (draft→…→completed), approval, consent, suppression, opt-out, per-tenant limits, analytics | ✅ Broadcasts ≈ campaigns incl. resume/lease/delivery analytics | 🟡 Approval flow, `campaigns` rename/extend, `suppression_records`, consent capture, opt-out commands, per-tenant caps, campaign approval permissions | 05/09 |
| 11 | Visual automation builder; triggers/conditions/actions; durable runs; versioned | ✅ xyflow builder, engine, waits, cron drain, logs, pending executions | 🟡 Versioning, timeouts, replay, cancellation, idempotency keys, approval for dangerous actions; durability proof (restart test) | 06 |
| 12.1–12.2 | Multi AI assistants w/ per-assistant config/channels/tools/hours/limits | 🟡 Single AI config per account (`ai_configs`) + auto-reply scope | 🔧 `ai_assistants` (+versions), per-assistant KB links/tools/limits | 06 |
| 12.3 | Provider abstraction | ✅ OpenAI/Anthropic/OpenAI-compatible adapters | ✅ Keep | ✅ |
| 12.4 | Knowledge base w/ chunk→embed→retrieve, tenant-isolated | ✅ Implemented (FTS + optional pgvector) | 🟡 Source references, DOCX/CSV/web ingestion breadth | 06 |
| 12.5–12.6 | Suggest/summarise/classify/extract/qualify; **4 autonomy levels** | 🟡 All-but-levels: draft suggestions, auto-reply bot (≈L3/4 ungoverned) | 🔧 Level enforcement + HITL approval inbox (L2) | 06 |
| 12.7 | Human handoff triggers | ✅ Handoff module exists (confidence/keyword/limit) | 🟡 Config UI completeness | 06 |
| 12.8 | AI metering: tokens/provider/model/assistant + budgets + plan caps | ✅ `ai_usage_log` + usage dashboard | 🔧 Assistant-scoped metering + plan budgets (Phase 03 dep) | 03/06 |
| 13 | Tasks & activities linked to records; priorities; notifications | 🟡 Notifications exist; ❌ tasks module absent | 🟡 `tasks`, `activities` + UI | 05 |
| 14 | Analytics: org dashboard/sales/comm/campaign/AI + export + scheduled | ✅ Dashboard RPCs + recharts | 🟡 AI analytics, dept filters, export, scheduling | 08/09 |
| 15.1–15.5 | Plans (Starter/Growth/Business/Enterprise), monthly/annual/custom, NGN/SAR/USD, states (trial→active→past_due→suspended→cancelled→expired) | ❌ None | ❌ Greenfield billing domain | 03/04 |
| 15.6–15.7 | Entitlement engine; immutable usage events; idempotent payment webhooks | ❌ None | 🔧 Guards + `usage_events` + billing webhook dedup | 03/04 |
| 15.8 | Billing portal (usage, invoices, upgrade/downgrade/cancel, methods) | ❌ None | 🟡 Provider-hosted portal or custom UI | 04 |
| 16 | Platform admin: org mgmt, plans, finance, ops (queues/jobs/alerts), audit logs | ❌ None | 🔧 `/platform` separate surface | 03 |
| 17 | Public API (contacts/conversations/messages/connections/broadcasts/webhooks), scoped keys, docs, customer webhooks, MCP read-only | ✅ Largely present; keys ✅; docs ✅; MCP ✅ | 🟡 Broadcasts→campaigns naming, usage/subscription endpoints, rate limiting per key, MCP token scopes aligned to new roles | 07 |
| 18 | i18n en/ar(RTL)/ha; regional settings per org | en/ko/pt/es; no ar/ha/RTL | 🟡 Translate + RTL layout pass + org locale/timezone/date/number formats | 08 |
| 19 | Design system: midnight navy + champagne gold + cloud white + slate; premium, restrained glass; WCAG 2.2 AA | Dark/navy-ish wacrm UI; generic shadcn/tremor aesthetic; no RTL; contrast unaudited | 🟡 Full rebrand (NEXORA tokens), a11y pass, motion/reduced-motion | 08 |
| 19.4–19.5 | Perm-aware desktop nav (Overview→AI Agents) + mobile bottom nav | Fixed sidebar; agents section exists | 🟡 Permission-aware nav model + bottom nav | 08 |
| 20 | Notifications: in-app + email; events; per-user prefs (channels/freq/quiet hours/dept) | In-app ✅; email ❌ (no mailer); prefs minimal | 🟡 Prefs model + email provider adapter + quiet hours | 09/08 |
| 21 | Target logical schema (identity/CRM/comms/campaigns/automation/AI/billing/infra) | ~40 tables — see 03; ~60% present under different names | 🔧 Reconciliation map (07 §3) + additive migrations only | 01–09 |
| 22 | RLS + membership + dept restrictions; encryption; audit; retention/deletion | ✅ Mostly (04) — single-membership flaw; no audit_logs; no retention jobs | 🔧 as per 04/07 | 01/03/09 |
| 23 | p95<500ms; 99.5%; fair per-tenant; durable workers; Redis queue | 🟡 Unknown perf baseline; no queue; 2 GB sandbox can’t validate | 🔧 Perf harness + worker infra decision (D-3) | 02/09 |
| 24 | Modular monolith; domains identity→integrations | Feature-folder monolith ≈ aligned | ✅ Keep; new domains as `src/modules/*` | ✅ |
| 25 | Phase 00–09 roadmap | — | Adopted w/ recalibration (07 §4) | — |
| 26 | Acceptance: 20 functional + 22 security tests + release gates | Tests: 1,728 unit; no cross-tenant security suite yet | 🟡 Add `tests/security/*` (PRD §26.2 verbatim) | 01/09 |
| 27 | Alpha→Beta→V1 release gates | N/A (template) | 🟡 Define in Ops runbook | 09 |
| 29 | Risks (legacy arch, tenancy, Meta dependency, serverless jobs, AI cost) | Mirrors reality | See 07 | — |
| 30 | Open decisions (12 items) | — | Tracked as D-1…D-12 in 07 | — |

## Summary counts

- ✅ Done as-is: ~14 PRD capabilities (mostly WhatsApp/broadcast/API/MCP/KB foundations)
- 🟡 Extend: ~26
- 🔧 Structural rework: 6 (tenancy, connections, permissions, platform plane, AI autonomy, webhook durability)
- ❌ Greenfield: 2 (billing/entitlements, platform admin)

**Effort read-across:** WACRM’s existence removes roughly **35–45%** of the naïve V1 build cost (CRM core, inbox, WhatsApp plumbing, automation engine, AI assistant, public API, MCP, test harness — all present and green). The remaining effort concentrates in **tenancy/permissions, billing, platform admin, and polish** — exactly the PRD’s hard parts.
