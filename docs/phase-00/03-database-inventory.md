# 03 — Database Inventory

**Source:** `supabase/migrations/001_initial_schema.sql` → `060_inbound_unsupported_reason.sql` (60 files; upstream never used 050/056). Total **7,386 LOC**. All policies idempotent (`DROP POLICY IF EXISTS` + `CREATE POLICY`). `supabase/ci/verify-schema.sql` provides post-migration assertions.

## 40 tables by domain

### Identity & accounts (current single-membership design)
- `profiles` — user_id UNIQUE, full_name, email, avatar_url, `account_id`, `account_role` (enum `account_role_enum` = owner|admin|agent|viewer). **Tenancy is carried on the profile row — one account per user by construction.**
- `accounts` — id, name, `owner_user_id` (UNIQUE → one account per owner), timestamps
- `account_invitations` — token_hash (SHA-256, plaintext returned once), role (CHECK ≠ owner), expiry, accepted_at; invite URLs published with optional `ALLOWED_INVITE_HOSTS` allow-list
- RPCs: `is_account_member(account_id, min_role)` (SECURITY DEFINER), account member/invitation/transfer-ownership RPCs (migrations 018–020), `handle_new_user` (signup → personal account + owner membership), `enforce_profile_privilege_columns` trigger (blocks direct `account_role`/`account_id` escalation)

### CRM core
- `contacts` (user_id + account_id; phone NOT NULL — the de-facto identity key; dedup via migration 022/036/040), `contact_notes`, `contact_tags`, `tags`, `contact_custom_values`, `custom_fields`
- `pipelines`, `pipeline_stages`, `deals` (currency-aware? — see 06 §Sales; `account_default_currency` migration 021)

### Communication
- `conversations`, `messages`, `message_reactions`, `message_templates` (Meta-synced), `whatsapp_config` (**UNIQUE(account_id)** — one number per org; **UNIQUE(phone_number_id)**), `pending_message_statuses`

### Campaigns (≈ broadcasts)
- `broadcasts`, `broadcast_recipients` (wamid, incremental counts 005, delivery lease + resume 037/038)

### Automation / Flows
- `automations`, `automation_steps`, `automation_pending_executions`, `automation_logs`
- `flows`, `flow_nodes`, `flow_edges`? — actual: `flows`, `flow_nodes`, `flow_runs`, `flow_run_events` (migration 010)

### AI
- `ai_configs` (one per account, encrypted provider keys), `ai_knowledge_documents`, `ai_knowledge_chunks` (FTS + optional pgvector embeddings), `ai_usage_log`

### SaaS / ops
- `api_keys` (hashed, scoped), `notifications`, `webhook_endpoints`, `quick_replies`, `member_presence`

### Absent (PRD §21) — full list in `06-prd-gap-analysis.md`
`account_memberships`, `departments`, `department_memberships`, `roles`, `permissions`, `role_permissions`, `tasks`, `activities`, `campaigns`/`campaign_recipients`/`suppression_records`, `plans`, `plan_entitlements`, `subscriptions`, `billing_customers`, `billing_transactions`, `invoices`, `usage_events`/`usage_counters`, `audit_logs`, `platform_admins`, `support_access_grants`, `job_outbox`, `idempotency_keys`, `webhook_deliveries`, `ai_assistants`, `ai_assistant_versions`, `ai_tool_permissions`, `message_attachments`, `conversation_events`, `whatsapp_connections` (as a distinct multi-row table), `job_outbox`.

## Security-relevant migrations of note

| Migration | Why it matters |
|---|---|
| 017 account_sharing | Single-tenancy → account-scoped multi-user; backfill; RLS swap; `whatsapp_config` UNIQUE(user_id)→UNIQUE(account_id) |
| 022 contact_phone_dedup · 036 conversation_contact_dedup · 040 contact_business_scoped_user_id | Data-integrity hardening for phone-keyed identity |
| 043 storage_scoped_select · 008 avatars · 055 authz_membership_holes | Storage RLS account-scoped; fixed profiles INSERT hole + flow-media policies |
| 044 internal_definer_grants · 047 account_membership_integrity · 055 | Tightened SECURITY DEFINER surface, membership integrity under concurrency |
| 054 webhook_status_integrity · 058 engine_race_gaps · 051/052/053 | Idempotency/race hardening for webhooks, automation engine, AI reply |
| 037 webhook_broadcast_reliability · 038 broadcast_resume | Broadcast durability patterns reusable for campaigns |
| 059 dashboard_overview | Pre-aggregated dashboard RPCs — pattern to reuse for admin analytics |

## RLS posture

- Every table above enables RLS; **164 `CREATE POLICY` statements** across migrations.
- Standard pattern: `USING (is_account_member(account_id, '<min_role>'))` with writes gated to `agent`+ or `admin`+ by data class (settings-class tables admin+; operational data agent+; read viewer+).
- Known weaknesses (all partly addressed upstream, but the **structural** issues remain):
  1. Membership is read from `profiles.account_id` — no way for one user in two orgs; every policy would need `account_memberships` EXISTS checks.
  2. `user_id` columns are retained on domain tables with dual meaning ("owning agent" vs legacy tenant) — documented in 017 as "no longer used for tenant isolation", but any policy still filtering on it is a latent bug; needs a systematic audit grep in Phase 01.
  3. Helper functions are SECURITY DEFINER with `search_path` pinned (good) but must be re-reviewed when membership becomes many-to-many (new `active_account_id` resolution).

## Verify-schema & migration CI

`supabase/ci/verify-schema.sql` asserts table/policy presence; `migrations.yml` runs migrations against ephemeral Postgres. NEXORA Phase 01 must keep this green and extend it with cross-tenant negative tests (PRD §26.2) as SQL-level assertions where feasible.
