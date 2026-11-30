# Phase 03 — Open Commercial Decisions (for the exit gate)

None of these may be decided inside Phase 03. Each is listed with a
recommendation so the reviewer can decide quickly.

1. **Backfill / grandfathering.** Post-deploy, existing orgs hold NO
   subscription → default-deny → **nobody can send until granted**. Options:
   (a) grant every org `fixture_scale` (everything unlimited) as a temporary
   migration courtesy with a sunset date; (b) grandfather onto a chosen paid
   tier; (c) force sign-up flow. *Recommendation: (a) with an explicit
   `entitlement_overrides` row per org, sunset by a calendar date in the
   ticket, then migrate to approved plans.* **This is the single most
   important decision at the gate.**
2. **Fixture catalog → real catalog.** Replace `fixture_*` plans/prices with
   approved names, amounts, currencies, intervals, tax treatment, and retire
   fixtures (`status='retired'` keeps historical FKs valid). Owner: commercial.
3. **Credit unit.** Today: 1 generation = 1 AI credit (flat). Alternatives:
   token-weighted tiers, model-tiered multipliers. Affects `ai.credits.monthly`
   semantics and customer-visible limits.
4. **Trial policy.** Seed default is 14 days on `fixture_starter`. Real
   default (days, target plan) is a product call. One trial per policy per
   org is enforced by `start_trial`.
5. **Cancel semantics.** Phase 03 applies cancels immediately (no provider to
   prorate). Phase 04 should choose immediate vs cancel-at-period-end
   (schema already has `cancel_at_period_end`).
6. **Grace/past_due access.** Currently past_due/grace keep full access.
   Product must decide the grace window length and what dunning does (emails = Phase 04).
7. **`broadcasts.monthly` on the dashboard fan-out.** Browser-driven sends
   can't be counted as "one campaign" server-side (creation is a client RLS
   insert). Options: leave metered per recipient (message quota), or force
   campaign creation through a server route and meter 1 per campaign.
   *Recommendation: server-route the wizard in Phase 04 alongside payments.*
8. **Seat definition.** Seats = active `account_memberships` + pending
   invitations. Decide whether `suspended` members should consume seats
   (they don't today) and whether invitations should expire seats on a
   shorter clock.
9. **Overage behavior.** Hard deny vs soft overage with later dunning.
   Hard deny is implemented; soft overage is a product decision.
10. **Enforcement rollout.** Deploy order (migration→app vs code-dark-launch
    with gates disabled), plus the comms plan for org admins hitting their
    first 403s.
