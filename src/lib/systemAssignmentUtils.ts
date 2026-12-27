/**
 * Shared helpers for per-agent Marketing Systems assignments.
 * Stored safely inside `profiles.sheet_urls.__allowed_systems` (JSONB) alongside Google Sheet URLs,
 * so no destructive schema changes are required and existing sheet links remain intact.
 * Safe to import from both server and client code.
 */

export const ALLOWED_SYSTEMS_KEY = "__allowed_systems";

/**
 * Extracts the explicitly configured list of allowed marketing system IDs for a profile.
 * Returns `null` if the profile has never had an explicit list saved yet (fallback = all systems).
 */
export function extractAllowedSystemIds(sheetUrls: any): string[] | null {
  if (!sheetUrls || typeof sheetUrls !== "object" || Array.isArray(sheetUrls)) {
    return null;
  }
  const raw = sheetUrls[ALLOWED_SYSTEMS_KEY];
  if (!Array.isArray(raw)) {
    return null;
  }
  return raw.filter((id: unknown): id is string => typeof id === "string" && id.length > 0);
}

/**
 * Extracts only the clean `{ [systemId]: url }` string map from `profiles.sheet_urls`,
 * stripping internal metadata keys such as `__allowed_systems`.
 */
export function extractCleanSheetUrls(sheetUrls: any): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!sheetUrls || typeof sheetUrls !== "object" || Array.isArray(sheetUrls)) {
    return clean;
  }
  for (const [key, val] of Object.entries(sheetUrls)) {
    if (key.startsWith("__")) continue;
    if (typeof val === "string") {
      clean[key] = val;
    }
  }
  return clean;
}

/**
 * Merges updated Google Sheet URLs and/or `allowedSystemIds` into the existing `sheet_urls` JSONB object
 * without either field overwriting the other.
 */
export function mergeSheetUrlsWithAllowedSystems(
  existingSheetUrls: any,
  nextSheetUrls?: Record<string, string>,
  nextAllowedSystemIds?: string[]
): Record<string, any> {
  const baseUrls =
    nextSheetUrls !== undefined
      ? extractCleanSheetUrls(nextSheetUrls)
      : extractCleanSheetUrls(existingSheetUrls);

  const resolvedAllowed =
    nextAllowedSystemIds !== undefined
      ? Array.from(new Set(nextAllowedSystemIds.filter(Boolean)))
      : extractAllowedSystemIds(existingSheetUrls);

  const merged: Record<string, any> = { ...baseUrls };
  if (resolvedAllowed !== null) {
    merged[ALLOWED_SYSTEMS_KEY] = resolvedAllowed;
  }
  return merged;
}

/**
 * Filters `allSystems` to only the systems enabled for the given agent's `sheet_urls`.
 * If the agent has no explicit assignment yet (`null`), all active systems are returned.
 */
export function filterSystemsForAgent<T extends { id: string }>(
  allSystems: T[],
  sheetUrls: any
): T[] {
  const allowed = extractAllowedSystemIds(sheetUrls);
  if (allowed === null) return allSystems;
  const allowedSet = new Set(allowed);
  return (allSystems || []).filter((sys) => allowedSet.has(sys.id));
}

/**
 * Reads a numeric expense value for `sysId` from a `daily_expenses` row (supporting legacy columns).
 */
export function getExpenseValueForSystem(expenseRow: any, sysId: string): number {
  if (!expenseRow) return 0;
  if (
    expenseRow.marketing_expenses &&
    typeof expenseRow.marketing_expenses === "object" &&
    expenseRow.marketing_expenses[sysId] !== undefined
  ) {
    return Number(expenseRow.marketing_expenses[sysId]) || 0;
  }
  if (sysId === "11111111-1111-1111-1111-111111111111") {
    return Number(expenseRow.marketing_1) || 0;
  }
  if (sysId === "22222222-2222-2222-2222-222222222222") {
    return Number(expenseRow.marketing_2) || 0;
  }
  if (sysId === "33333333-3333-3333-3333-333333333333") {
    return Number(expenseRow.marketing_3) || 0;
  }
  return 0;
}

/**
 * Builds a complete `{ [systemId]: number }` map containing EVERY active marketing system
 * (defaulting unassigned/unused systems to `0`), while preserving any extra historical keys
 * already present in `inputExpenses`.
 *
 * This guarantees external webhooks (e.g., Supabase -> Google Sheets Sync) always receive the
 * full dynamic set of active marketing systems even when an agent's UI hides unassigned systems,
 * and automatically includes any newly created systems in the future.
 */
export function buildFullMarketingExpensesMap(
  activeSystemIds: string[],
  inputExpenses?: Record<string, any> | null,
  legacyFallbacks?: {
    marketing1?: number | null;
    marketing2?: number | null;
    marketing3?: number | null;
  }
): Record<string, number> {
  const raw =
    inputExpenses && typeof inputExpenses === "object" && !Array.isArray(inputExpenses)
      ? inputExpenses
      : {};
  const result: Record<string, number> = {};

  for (const sysId of activeSystemIds) {
    if (!sysId) continue;
    if (raw[sysId] !== undefined && raw[sysId] !== null && raw[sysId] !== "") {
      result[sysId] = Number(raw[sysId]) || 0;
    } else if (
      sysId === "11111111-1111-1111-1111-111111111111" &&
      legacyFallbacks?.marketing1 !== undefined &&
      legacyFallbacks.marketing1 !== null
    ) {
      result[sysId] = Number(legacyFallbacks.marketing1) || 0;
    } else if (
      sysId === "22222222-2222-2222-2222-222222222222" &&
      legacyFallbacks?.marketing2 !== undefined &&
      legacyFallbacks.marketing2 !== null
    ) {
      result[sysId] = Number(legacyFallbacks.marketing2) || 0;
    } else if (
      sysId === "33333333-3333-3333-3333-333333333333" &&
      legacyFallbacks?.marketing3 !== undefined &&
      legacyFallbacks.marketing3 !== null
    ) {
      result[sysId] = Number(legacyFallbacks.marketing3) || 0;
    } else {
      result[sysId] = 0;
    }
  }

  for (const [key, val] of Object.entries(raw)) {
    if (!key || key in result) continue;
    result[key] = Number(val) || 0;
  }

  return result;
}
