# Several WhatsApp Business Accounts on one wacrm deployment

Issue #500 asked how one deployment can serve accounts whose numbers
belong to different WhatsApp Business Accounts (WABAs), given that
`META_APP_SECRET` and `META_APP_ID` are deployment-wide environment
variables. Short answer: WABAs are per account; since #500 the webhook
accepts several app secrets, and since Phase 02 (`062_whatsapp_connections`,
2026-11-29) a connection may also carry its **own Meta App id and app
secret**. This page walks through the setups, current as of Phase 02.

## What is per account and what is per deployment

| Value | Lives in | Scope |
| --- | --- | --- |
| Phone Number ID, WABA ID, access token, verify token, two-step PIN | `whatsapp_connections` (or legacy `whatsapp_config`) | per connection |
| Meta App id override (`meta_app_id`) | `whatsapp_connections.meta_app_id` | per connection; NULL = deployment `META_APP_ID` |
| App secret override (`app_secret_encrypted`) | `whatsapp_connections` | per connection; NULL = deployment `META_APP_SECRET` |
| Webhook callback URL | your Meta App → WhatsApp → Configuration | per Meta App |
| `META_APP_SECRET` | server environment | per deployment — **may list several**; per-connection secrets join the candidate set |
| `META_APP_ID` | server environment | per deployment default; a connection's own `meta_app_id` wins for template header uploads |

Meta signs every webhook delivery with the secret of the App the WABA is
subscribed to. wacrm checks that signature (against the deployment list
**and** any per-connection app secrets) before it looks at the body, then
routes the payload to the connection whose `phone_number_id` matches the
delivery.

## Setup A — many accounts, one Meta App, many WABAs (works out of the box)

This is the normal case for an agency or a company with several
brands. Nothing to configure beyond a single-tenant install.

1. Create one Meta App and add the WhatsApp product. Under
   **WhatsApp → Configuration** set the callback URL to
   `https://<your host>/api/whatsapp/webhook` and subscribe to the
   `messages` field. Set `META_APP_SECRET` to this app's secret.
2. For each WABA, make sure the Business portfolio that owns it has
   access to the app (Business Settings → Accounts → WhatsApp accounts →
   Assigned assets, or add the WABA through the app's WhatsApp product).
3. Each wacrm account connects its number exactly as before (the
   legacy Settings → WhatsApp tab writes `whatsapp_config`; Phase 02
   mirrors existing rows into `whatsapp_connections` on migration —
   see "Setup D" below for provisioning additional connections).

Constraints:

* One phone number can be connected to one wacrm account only — Meta
  routes globally by `phone_number_id`, and the connections table
  enforces it with a unique index.
* The **verify token** typed into the Meta App's webhook settings must
  equal a verify token saved by at least one connection (or legacy
  config row); the handshake (`GET /api/whatsapp/webhook`) accepts any
  connection's token alongside the legacy ones.

## Setup B — WABAs under different Meta Apps

Sometimes the WABAs cannot share an app: two clients each own their own
Meta App and portfolio, or an existing app cannot be granted access to
another business's WABA. Each app signs webhooks with its own secret,
so wacrm needs all of them.

1. In **every** Meta App, set the same callback URL
   (`https://<your host>/api/whatsapp/webhook`) and subscribe to
   `messages`. Use a verify token that at least one connection has
   saved (see the note above).
2. Set `META_APP_SECRET` to the comma-separated list of all those apps'
   secrets:

   ```
   META_APP_SECRET=secret-of-app-one,secret-of-app-two
   ```

   Whitespace around commas is ignored, empty slots are dropped. A
   delivery is accepted when its `X-Hub-Signature-256` matches **any**
   listed secret or **any** per-connection `app_secret_encrypted`;
   each comparison is constant-time. An empty or comma-only value still
   fails closed — every request is rejected.
3. Each wacrm account connects its number exactly as in setup A.

Rotating a deployment secret: add the new one to the list, redeploy, then
rotate in Meta, then remove the old one. Deliveries keep verifying
throughout. Rotating a **per-connection** secret: write the new
ciphertext to `whatsapp_connections.app_secret_encrypted` via service
role; no redeploy needed.

## Setup C — per-account Meta App id (now supported per connection)

Until Phase 02, `META_APP_ID` was a single deployment value used for
Meta's Resumable Upload when a message template has an **image header**
(the header sample must be an app-scoped upload handle, not a URL).

Phase 02 adds `whatsapp_connections.meta_app_id`: a connection may live
under its own Meta App, and template submission then performs the header
upload against **that** app's id (authenticated with the connection's own
token). Leave `meta_app_id` NULL to keep the deployment-wide
`META_APP_ID` behaviour. The same per-connection override exists for
the app secret (signature validation), so a connection under its own app
is now fully self-describing.

**Caveat (2026-11-29):** the provisioning API/UI for creating additional
connections is not shipped yet (Phase 02 shipped the infrastructure and
read paths). Until the provisioning wizard lands, additional connections —
including per-app ones — are created as rows in `whatsapp_connections`
via service role (token + secret encrypted at rest), after which
outbound/inbound resolution picks them up immediately. Text-only
templates, sending, receiving and everything else are unaffected either
way.

## Setup D — provisioning additional connections (today)

1. Collect for the new number: `phone_number_id`, `waba_id`, a
   system-user token that can manage that WABA, and (optionally) the
   app id/secret of the Meta App the WABA is subscribed to.
2. Insert the connection under the owning org:
   `insert into whatsapp_connections (account_id, label, waba_id,
   phone_number_id, access_token_encrypted, verify_token_encrypted,
   meta_app_id, app_secret_encrypted, status, user_id)
   values (…, encrypt(token), …, 'active', …);`
   (encryption = AES-256-GCM via the app layer — reuse
   `encryptConnectionSecret` from `src/lib/whatsapp/connections.ts` or
   the backfill procedure in `062_whatsapp_connections.sql`.)
3. Settings → Channels now lists it; sends from conversations bound to it
   resolve its token automatically; the inbox channel picker appears
   once a second live connection exists.
4. Re-check: outbound resolution prefers the org's newest `active`
   connection when a conversation has no `connection_id` — pin a
   conversation to a channel by `update conversations set
   connection_id = … where id = …` if you need deterministic routing.

## Checking a multi-WABA deployment

* Settings → Channels lists every connection with its status dot and the
  last recorded health snapshot (when a probe job is configured; Phase 02
  ships the table + classifier, not the scheduler).
* Settings → WhatsApp → **Verify with Meta** runs the per-number checks
  (`phone_metadata_ok`, `waba_subscribed_to_app`, `locally_marked_registered`)
  against the resolved connection (legacy fallback included).
* A webhook delivery that is rejected with 401 means no deployment secret
  and no per-connection secret produced its signature — the WABA is
  subscribed to an app whose secret is registered nowhere.
* `whatsapp_webhook_events` holds the last deliveries per connection —
  filter by `connection_id` to debug one number without the rest.
