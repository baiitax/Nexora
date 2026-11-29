"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Check, ChevronsUpDown, UsersRound } from "lucide-react";
import { toast } from "sonner";

import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import type { AccountRole } from "@/lib/auth/roles";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

// The multi-organization switcher (NEXORA Phase 01, PRD §5.2).
// Shows the org the caller is acting in right now and, when they
// belong to more than one, offers a dropdown to switch. Selection
// is validated server-side on every request — this component is
// purely the picker. A full page reload follows a switch so no
// org-scoped client state can leak across contexts.

const ROLE_CHIP_CLASS: Record<AccountRole, string> = {
  owner: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  admin: "border-primary/40 bg-primary/10 text-primary",
  agent: "border-border bg-muted text-foreground",
  viewer: "border-border bg-card text-muted-foreground",
};

export function OrgSwitcher() {
  const t = useTranslations("Sidebar");
  const {
    accounts,
    account,
    accountRole,
    activeAccountId,
    switchAccount,
    profileLoading,
  } = useAuth();
  const [switching, setSwitching] = useState(false);

  // Don't render a half-resolved state — the strip would flash.
  if (profileLoading) return null;

  const current =
    accounts.find((m) => m.accountId === activeAccountId) ?? null;
  const displayName = current?.accountName ?? account?.name ?? null;
  const displayRole = current?.role ?? accountRole;

  if (!displayName) return null;

  // Solo organization — render a static strip, not a picker.
  if (accounts.length <= 1) {
    return (
      <div className="mb-2 flex items-center gap-2 px-3 text-xs text-muted-foreground">
        <UsersRound className="size-3.5 shrink-0" />
        <span className="truncate" title={displayName}>
          {displayName}
        </span>
        {displayRole ? (
          <span
            className={cn(
              "ml-auto inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider",
              ROLE_CHIP_CLASS[displayRole],
            )}
          >
            {t(`role${displayRole.charAt(0).toUpperCase()}${displayRole.slice(1)}` as "roleOwner")}
          </span>
        ) : null}
      </div>
    );
  }

  async function handleSwitch(accountId: string) {
    if (accountId === activeAccountId || switching) return;
    setSwitching(true);
    try {
      await switchAccount(accountId);
      // switchAccount performs a full reload on success.
    } catch (err) {
      setSwitching(false);
      toast.error(err instanceof Error ? err.message : t("switchFailed"));
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t("switchOrganization")}
        disabled={switching}
        className="mb-2 flex w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/60 focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
      >
        <UsersRound className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={displayName}>
          {displayName}
        </span>
        {displayRole ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wider",
              ROLE_CHIP_CLASS[displayRole],
            )}
          >
            {t(`role${displayRole.charAt(0).toUpperCase()}${displayRole.slice(1)}` as "roleOwner")}
          </span>
        ) : null}
        <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={6} className="w-64">
        <DropdownMenuLabel>{t("yourOrganizations")}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {accounts.map((m) => {
          const isActive = m.accountId === activeAccountId;
          return (
            <DropdownMenuItem
              key={m.accountId}
              onSelect={() => void handleSwitch(m.accountId)}
              className="flex items-center gap-2"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{m.accountName || "—"}</span>
                <span className="block text-[10px] uppercase tracking-wider text-muted-foreground">
                  {t(`role${m.role.charAt(0).toUpperCase()}${m.role.slice(1)}` as "roleOwner")}
                </span>
              </span>
              {isActive ? <Check className="size-4 shrink-0 text-primary" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
