#!/usr/bin/env bash
# Applies supabase/migrations/*.sql (or a subset passed as args) to the
# hosted acceptance-staging project via a TRANSIENT edge function named
# `sql-exec-tmp`.
#
# The transient function and its SQL_EXEC_SECRET were created, used, and
# DELETED on 2026-11-30 after the acceptance rehearsal (evidence in
# docs/phase-03/17-final-acceptance-package.md). To re-apply migrations
# to the staging project, recreate an equivalent function + secret first.
# Never run this against a shared/production project.
#
# Usage: apply-via-function.sh [file ...]   (default: all, in sorted order)
set -u
REF=lmouhltbvcnowxccycfc
SECRET=$(cat /home/user/.nexora-staging/sql_exec_secret)
URL="https://${REF}.supabase.co/functions/v1/sql-exec-tmp"
if [ "$#" -gt 0 ]; then FILES=("$@"); else FILES=($(ls supabase/migrations/*.sql | sort)); fi
fail=0
for f in "${FILES[@]}"; do
  out=$(curl -s -X POST "$URL" -H "x-sql-secret: $SECRET" -H "Content-Type: application/octet-stream" --data-binary @"$f")
  if printf '%s' "$out" | grep -q '"ok":true'; then
    echo "OK    $(basename "$f")"
  else
    echo "FAIL  $(basename "$f")  -> $out"
    fail=1
    break
  fi
done
exit $fail
