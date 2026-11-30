// ============================================================
// Server-side, entitlement-guarded contact creation.
//
// THE authoritative path for every application flow that inserts
// into `contacts`: the manual form, CSV import, the broadcast
// wizard's CSV audience, and (via resolve-conversation) the
// public v1 messages API. Browser inserts are closed off at the
// database in migration 064 — authenticated members can no longer
// INSERT into contacts/broadcasts/broadcast_recipients at all — so
// every caller here runs with the SERVICE ROLE and enforces the
// contacts.max capacity against a live COUNT before writing.
//
// Doctrine:
//   - Default-deny. If the capacity gate cannot be resolved
//     (entitlement system unavailable / misconfigured) the insert
//     is denied with 403 `entitlement_exceeded` — never allowed.
//   - The capacity decision is O(1) per call against a live COUNT;
//     the bulk path makes ONE decision for the whole batch so a
//     1 000-row import can't smuggle 1 000 rows through a single
//     spare slot.
//   - Inbound WhatsApp ingestion never comes through this module.
//   - Unique-index races (23505) re-resolve to the winner row
//     instead of failing — same backstop every other path uses.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import { serviceDb } from '@/lib/saas/db';
import { guardCapacity } from '@/lib/saas/enforce';
import { ENTITLEMENT_KEYS } from '@/lib/saas/entitlements/catalogue';
import {
  dedupeByPhone,
  findExistingContact,
  isUniqueViolation,
  normalizeKey,
} from '@/lib/contacts/dedupe';
import {
  assignImportedContactTags,
  resolveImportTagIds,
  type ContactTagAssignment,
} from '@/lib/contacts/resolve-import-tags';

export interface CreateContactInput {
  phone: string;
  name?: string | null;
  email?: string | null;
  company?: string | null;
}

/** Thrown when the capacity gate denies a creation. */
export class ContactCapacityError extends Error {
  readonly response: NextResponse;
  constructor(response: NextResponse) {
    super('Contact capacity reached for this plan');
    this.name = 'ContactCapacityError';
    this.response = response;
  }
}

export interface CreatedContact {
  id: string;
  /** false when the phone already existed (nothing was inserted). */
  created: boolean;
}

/** Live COUNT of contacts in the account (service role). */
export async function liveContactCount(
  db: SupabaseClient,
  accountId: string,
): Promise<number> {
  const { count, error } = await db
    .from('contacts')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId);
  if (error) {
    // Default-deny: an unreadable count is treated as full, not as zero.
    console.error('[contacts/server-create] live count failed', error.message);
    return Number.MAX_SAFE_INTEGER;
  }
  return count ?? 0;
}

/**
 * Create (or match) a single contact. Throws ContactCapacityError
 * when the org is at the contacts.max capacity.
 */
export async function createContactForAccount(
  db: SupabaseClient = serviceDb(),
  accountId: string,
  userId: string,
  input: CreateContactInput,
): Promise<CreatedContact> {
  const phone = input.phone.trim();

  const existing = await findExistingContact(db, accountId, phone);
  if (existing) return { id: existing.id, created: false };

  const count = await liveContactCount(db, accountId);
  const gate = await guardCapacity(
    accountId,
    ENTITLEMENT_KEYS.contactsMax,
    count,
    1,
  );
  if (!gate.allowed) throw new ContactCapacityError(gate.response);

  const { data: created, error } = await db
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: userId,
      phone,
      name: input.name?.trim() || null,
      email: input.email?.trim() || null,
      company: input.company?.trim() || null,
    })
    .select('id')
    .single();

  if (error || !created) {
    // Lost a race with a concurrent create — re-resolve to the winner.
    if (isUniqueViolation(error)) {
      const raced = await findExistingContact(db, accountId, phone);
      if (raced) return { id: raced.id, created: false };
    }
    console.error('[contacts/server-create] insert failed', error);
    throw new Error('Failed to create contact');
  }

  return { id: created.id, created: true };
}

export interface BulkCreateRow extends CreateContactInput {
  tagNames?: string[];
}

export interface BulkCreateOptions {
  /** May the import auto-create missing tag definitions (admin+). */
  canCreateTags: boolean;
}

export interface BulkCreateResult {
  imported: number;
  /** Duplicates within the file + contacts already in the account. */
  skipped: number;
  duplicatesInFile: number;
  invalidPhone: number;
  failed: number;
  failedDetails: { phone: string; name?: string; reason: string }[];
  tagsAssigned: number;
  skippedTagNames: string[];
}

const CHUNK = 50;

/**
 * Bulk-create contacts for CSV import / CSV broadcast audiences.
 * ONE capacity decision for the whole batch: the number of genuinely
 * new rows is checked against the contacts.max limit before any row
 * is written, so a big file cannot exceed the plan by racing itself.
 */
export async function createContactsBulkForAccount(
  rows: BulkCreateRow[],
  accountId: string,
  userId: string,
  options: BulkCreateOptions,
  db: SupabaseClient = serviceDb(),
): Promise<BulkCreateResult> {
  const { unique, duplicates, invalid } = dedupeByPhone(rows);

  // Which of the normalized keys already exist in this account?
  const keys = unique.map((r) => normalizeKey(r.phone));
  const existing = new Set<string>();
  for (let i = 0; i < keys.length; i += 200) {
    const slice = keys.slice(i, i + 200);
    const { data, error } = await db
      .from('contacts')
      .select('phone_normalized')
      .eq('account_id', accountId)
      .in('phone_normalized', slice);
    if (error) {
      // Default-deny: treat as "we cannot tell what exists" — fail the
      // whole import rather than mass-insert over a blind spot.
      console.error('[contacts/server-create] existing-lookup failed', error.message);
      throw new Error('Failed to check existing contacts');
    }
    for (const row of (data ?? []) as { phone_normalized: string | null }[]) {
      if (row.phone_normalized) existing.add(row.phone_normalized);
    }
  }

  const toCreate = unique.filter((r) => !existing.has(normalizeKey(r.phone)));
  const skippedExisting = unique.length - toCreate.length;

  // Single atomic capacity decision for the batch.
  if (toCreate.length > 0) {
    const count = await liveContactCount(db, accountId);
    const gate = await guardCapacity(
      accountId,
      ENTITLEMENT_KEYS.contactsMax,
      count,
      toCreate.length,
    );
    if (!gate.allowed) throw new ContactCapacityError(gate.response);
  }

  let imported = 0;
  let failed = 0;
  const failedDetails: BulkCreateResult['failedDetails'] = [];
  /** normalizeKey → created contact id, filled as inserts land. */
  const createdByKey = new Map<string, string>();

  for (let i = 0; i < toCreate.length; i += CHUNK) {
    const chunk = toCreate.slice(i, i + CHUNK);
    const payload = chunk.map((row) => ({
      user_id: userId,
      account_id: accountId,
      phone: row.phone,
      name: row.name?.trim() || null,
      email: row.email?.trim() || null,
      company: row.company?.trim() || null,
    }));

    const { data, error } = await db.from('contacts').insert(payload).select('id, phone');

    if (!error) {
      for (const row of (data ?? []) as { id: string; phone: string }[]) {
        imported++;
        createdByKey.set(normalizeKey(row.phone), row.id);
      }
      continue;
    }

    // Retry row-by-row so one bad row doesn't sink the chunk.
    for (const row of payload) {
      const { data: single, error: singleErr } = await db
        .from('contacts')
        .insert(row)
        .select('id, phone')
        .single();
      if (!singleErr && single) {
        imported++;
        createdByKey.set(
          normalizeKey((single as { id: string; phone: string }).phone),
          (single as { id: string; phone: string }).id,
        );
      } else if (isUniqueViolation(singleErr)) {
        // Raced with a concurrent create — count as skipped, not failed.
        // (Caller-visible semantics match the pre-existing import flow.)
      } else {
        failed++;
        console.error('[contacts/server-create] row insert failed', row.phone, singleErr);
        failedDetails.push({
          phone: row.phone,
          name: row.name ?? undefined,
          reason:
            (singleErr as { message?: string } | null)?.message || 'Insert failed',
        });
      }
    }
  }

  // ---- tags (best-effort; never masks a successful contact import) ----
  let tagsAssigned = 0;
  let skippedTagNames: string[] = [];
  const tagNames = toCreate.flatMap((r) => r.tagNames ?? []);
  if (tagNames.length > 0 && imported > 0) {
    try {
      const { tagIdByKey, skippedNames } = await resolveImportTagIds(db, {
        accountId,
        userId,
        tagNames,
        canCreateTags: options.canCreateTags,
      });
      skippedTagNames = skippedNames;
      const assignments: ContactTagAssignment[] = [];
      for (const row of toCreate) {
        if (!row.tagNames || row.tagNames.length === 0) continue;
        const contactId = createdByKey.get(normalizeKey(row.phone));
        if (!contactId) continue;
        assignments.push({ contactId, tagNames: row.tagNames });
      }
      tagsAssigned = await assignImportedContactTags(db, assignments, tagIdByKey);
    } catch (err) {
      // Tags are non-fatal for the import; the contacts are in.
      console.warn('[contacts/server-create] tag assignment failed', err);
    }
  }

  return {
    imported,
    skipped: skippedExisting + duplicates,
    duplicatesInFile: duplicates,
    invalidPhone: invalid,
    failed,
    failedDetails,
    tagsAssigned,
    skippedTagNames,
  };
}
