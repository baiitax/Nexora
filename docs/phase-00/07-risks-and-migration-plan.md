# 07 — Risk Register & Phase 01 Migration Plan

## 1. Risk register

| ID | Risk | L | I | Mitigation / owner |
|---|---|---|---|---|
| R-1 | **Cross-tenant data leak during tenancy rewrite** (single→multi membership) | M | C | Additive `account_memberships`; rewrite `is_account_member`; 100% policy re-derived; PRD §26.2 negative tests as SQL + e2e; no dual-write window; Phase 01 gate |
| R-2 | **Latent `user_id`-scoped policy or query** serves wrong tenant post-migration | M | H | Systematic `grep -R "user_id"` audit of every policy + service-role code path; replace with membership join; CI lint rule (custom) banning bare `eq('user_id', auth.uid())` for tenancy |
| R-3 | **Library `after()` inbound processing drops events** (serverless best-effort) | M | H | Phase 02 persist-then-ack + drain; dead-letter table; idempotent reprocessing (`whatsapp_webhook_events.event_id UNIQUE`) |
| R-4 | **Meta App Review delays Embedded Signup** (weeks; permission approvals) | H | M | Ship Phase 02 with manual token entry (works today); Embedded Signup behind `NEXT_PUBLIC_EMBEDDED_SIGNUP=1`; apply for review in parallel |
| R-5 | **AI cost blowout** (auto-reply + campaigns) | M | M | Plan budgets + `ai.tokens` entitlement + per-assistant daily cap + circuit breaker on spend; metering already logged |
| R-6 | **2 GB dev sandbox cannot run `next build`** (observed) | H | L | CI is build authority; provision ≥8 GB CI / preview deploys; do not chase local Turbopack OOM |
| R-7 | **Upstream drift** (wacrm 0.8.0 → future security fixes) | M | M | Keep `upstream` remote; quarterly `git fetch upstream` + cherry-pick security patches; document cherry-pick policy |
| R-8 | **MIT attribution/brand confusion** (NEXORA vs WACRM) | L | M | Keep LICENSE; NOTICE file; NEXORA README states “derived from wacrm (MIT)”; no use of upstream marks in marketing |
| R-9 | **Trademark: NEXORA conflicts** (identified in PRD §29.2) | M | M | Keep “provisional working name” until clearance; design tokens/logo independent |
| R-10 | **RTL/localisation defects** (Arabic mirroring breaks layouts) | M | M | Logical CSS properties; `dir=rtl` smoke tests; native-Arabic review; snapshot tests for key screens |
| R-11 | **Billing correctness** (duplicate/failed payment webhooks) | M | H | Idempotency keys + `billing_webhook_events` dedup; reconciliation job; Phase 04 test suite incl. replay |
| R-12 | **Node 22 toolchain drift** (repo engines ≥22.12; sandbox Node 20) | H | L | `.nvmrc`=22.12.0; CI Node 22; contributors documented |
| R-13 | **Entitlement bypass via direct API** (PRD §10.4) | M | H | All guards server-side in shared `requireEntitlement()`; /api/v1 shares same guards; security tests call API directly |
| R-14 | **`message_status` regression on out-of-order Meta callbacks** | L | M | Precedence state machine already present; add append-only `message_status_events`; property tests for ordering permutations |
| R-15 | **Backup/restore never tested** | H | H | Phase 09: automated Supabase PITR check + restore drill to staging; document RPO/RTO |
| R-16 | **Service-role key misuse in new code** | M | H | Lint forbid `SUPABASE_SERVICE_ROLE_KEY` outside `src/lib/supabase/admin|server-only.ts`; code review checklist; `server-only` package |
| R-17 | **Voice/media storage crossing tenants** (user-prefixed buckets) | M | H | Re-scope every bucket to `account-<id>/…`; policies via membership join; migration + test |

L/I: L=likelihood, I=impact (C=critical…). Owners assigned at Phase kickoff.

## 2. Phase 01 — Identity & Multi-Tenancy (detailed)

**Goal:** one user ∈ many orgs; secure switching; zero cross-tenant access. (PRD Phase 01, 5–8 wd.)

### Schema (additive migrations 061+)
1. `account_memberships(id, account_id→accounts, user_id→auth.users, role account_role_enum→reuse or new org_role_enum, status TEXT check in ('active','suspended','removed'), created_at, updated_at, UNIQUE(account_id,user_id))`
2. Backfill: one membership per existing `profiles` row (`status='active'`, role from `profiles.account_role`) — **before** any policy change
3. `is_account_member(account_id)` → EXISTS membership(active); `is_account_member(account_id, min_role)` with role rank (owner>admin>agent>viewer) — same signature, body change ⇒ policies keep working
4. `set_active_account(account_id)` RPC: validates caller membership, writes cookie/claims; server helper `getActiveAccount()` (cookie + membership check every request — **never** trust browser value alone)
5. Signup trigger: create personal account + owner membership (was: `profiles.account_role`)
6. Keep `profiles.account_id`/`account_role` as **deprecated** read-only mirrors for one release, then drop (062)
7. `account_invitations`: add `email` (optional), `department_ids` (Phase 05), never-eject semantics (accept = additive membership) — already true; add tests

### Application changes
- Org switcher in sidebar (list accessible orgs; switch → `router.refresh()` + realtime re-subscribe + query cache purge)
- `requireActiveAccount()` helper; every server action/route handler asserts membership for the **target** account_id (not the cookie blindly)
- All service-role queries gain explicit `.eq('account_id', activeAccountId)` where missing (systematic audit)
- Storage paths → `account-<id>/…`; policies updated
- `/api/v1` keys stay account-scoped (a key belongs to one org — correct semantics; document)

### Tests (must all pass to exit)
PRD §26.2 subset, automated: cross-tenant read/write blocked on contacts/conversations/messages/deals/broadcasts; switch-into-non-member rejected; removed member loses access instantly (membership status='removed' ⇒ `is_account_member=false`); viewer cannot send; org-id spoof from browser ignored; cross-tenant FK insert rejected; invitation replay rejected; **concurrent** remove+switch race.

### No-go items for Phase 01
No billing, no departments (schema lands empty, UI later), no Meta changes, no rebrand. Pure tenancy.

## 3. Schema reconciliation map (PRD §21 vs WACRM)

| PRD domain | WACRM tables (keep) | New in NEXORA |
|---|---|---|
| Identity & tenancy | accounts, account_invitations, profiles | account_memberships, departments, department_memberships, roles, permissions, role_permissions |
| CRM | contacts, tags, contact_tags, custom_fields, contact_custom_values, contact_notes, pipelines, pipeline_stages, deals | tasks, activities, segments, lifecycle config |
| Communication | conversations, messages, message_reactions, message_templates, whatsapp_config→whatsapp_connections, pending_message_statuses | message_attachments, message_status_events, conversation_events, channel_health_events, whatsapp_webhook_events |
| Campaigns | broadcasts, broadcast_recipients | campaigns(+recipients/events as extension), suppression_records, campaign_approvals |
| Automation | automations, automation_steps, automation_pending_executions, automation_logs, flows* | automation_versions, automation_edges, idempotency via job_outbox |
| AI | ai_configs, ai_knowledge_documents/chunks, ai_usage_log | ai_assistants, ai_assistant_versions, ai_tool_permissions, ai_conversation_sessions |
| Billing | — | plans, plan_entitlements, subscriptions, subscription_addons, billing_customers, billing_transactions, invoices, usage_events, usage_counters, payment_webhook_events |
| Infrastructure | webhook_endpoints, api_keys | job_outbox, idempotency_keys, webhook_deliveries, audit_logs, platform_admins, support_access_grants |

Migration names: continue upstream sequence → NEXORA starts at `061_*`.

## 4. Recalibrated phase estimates (post-Phase-00)

Phase 00: **done** (this package; 3–5 wd → actual ~1 day). Remaining (focused days, 1 senior eng):

| Phase | PRD est. | Recalibrated | Driver |
|---|---|---|---|
| 01 Identity & multi-tenancy | 5–8 | **8–12** | RLS rewrite breadth; every policy + query path retested |
| 02 WhatsApp multi-connection | 6–10 | **8–12** | connection-scoped app creds; webhook table; status events; health watcher |
| 03 SaaS control plane | 5–8 | **7–10** | platform surface + plans/entitlements core |
| 04 Billing | 4–7 | **6–9** | Paystack+Flutterwave adapters; webhook idempotency; invoices; proration |
| 05 CRM & departments | 5–8 | **7–10** | depts/permissions/roles+assign rules+tasks+lifecycle |
| 06 Automation & AI | 6–10 | **8–12** | assistants multi-tenant; autonomy levels; budgets; durability proof |
| 07 API & integrations | 4–7 | **5–8** | mostly additive |
| 08 UX & localisation | 5–8 | **8–12** | RTL is expensive; brand system; WCAG 2.2 AA pass |
| 09 Production acceptance | 7–10 | **7–10** | unchanged |
| **Total** | 50–81 | **~64–95** | add 25–35% vs PRD for tenancy+RTL; offset by 35–45% build-cost avoidance already banked |

## 5. Open decisions (carry from PRD §30, owners + latest state)

- **D-1** Agency client workspaces under parent org? — recommend **yes, via departments + scoped roles first; dedicated workspace entity later** (Phase 05 discovery)
- **D-2** Dedicated DB for enterprise? — defer to V1.1; design orgs table with `infra_tier` now
- **D-3** Platform Meta App default vs BYO? — **platform-managed default (NEXORA app + Embedded Signup), BYO supported**; infra host for workers: **Railway/Render** (persistent) with Vercel web tier
- **D-4** Who pays Meta? — customer pays Meta direct (current templates flow assumes customer WABA); document
- **D-5** Default AI provider — **Anthropic Claude (Haiku) for auto-reply; OpenAI-compatible embeddings optional**; BYO key stays
- **D-6** AI in plans vs add-on — **included metered quota per plan + overage add-on** (needs D-8 pricing input)
- **D-7** Nigeria payment provider — **Paystack primary** (NGN), Flutterwave fallback — pending eligibility check
- **D-8** Saudi provider/methods — **Moyasar or PayTabs + Mada/Apple Pay** — pending merchant account; Stripe only if eligible (USD international)
- **D-9** Custom domains on higher plans — **yes, Business+** (Vercel API automation); V1.1
- **D-10** White-label — **no in V1**; revisit post-V1
- **D-11** Retention periods — propose: messages 24 mo default, configurable 90d–∞; deletion on org close = 30-day soft window → hard purge; legal review required (PRD §22.6)
- **D-12** Essential first-customer integrations — **WhatsApp (core), CSV import, Paystack, email notifications** (Resend/Postmark), Google Calendar (appointments) — confirm with 3 design partners

## 6. Phase 01 kickoff checklist
- [ ] Create independent NEXORA GitHub repo; push current tree as `main` @ `v0.9.0-prep` tag; protect `main`; CI green (build on GH runner)
- [ ] Attach PRD to `docs/product/prd-v1.0.md`; this package stays as `docs/phase-00/`
- [ ] Branch `phase/01-multi-tenancy`; migration `061_account_memberships.sql`; supabase local dev via CLI; `verify-schema.sql` extended
- [ ] Weekly risk review (R-1/R-2 top of mind)
