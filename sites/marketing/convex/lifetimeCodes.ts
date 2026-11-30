import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";

/**
 * Lifetime promo codes — the ONE place they are checked (server only).
 *
 * Every code lives in the couponCodes table (active, usageLimit, expiresAt,
 * usageCount). The browser never sees the list; it sends what the parent
 * typed and the server decides.
 *
 * DAWSFRIEND and DEWITT predate the table and were hardcoded in the signup
 * page, the signup form and the promo route, with no usage limit. They stay
 * honoured, but the first time one is redeemed it is written into the
 * couponCodes table with a cap (uses so far + LEGACY_NEW_REDEMPTIONS). From
 * then on the table row is the only authority: set active=false or change
 * usageLimit in the Convex dashboard to stop or widen it.
 */

// Apps a lifetime code may grant. SafeReads and SafeSpark are retired
// (src/lib/retiredApps.ts) and SafeSpark is a separate paid tier, so a code
// never grants them even if its row lists them.
export const LIFETIME_CODE_APPS = ["safetunes", "safetube", "safestudy"] as const;
type LiveApp = (typeof LIFETIME_CODE_APPS)[number];

const LEGACY_LIFETIME_CODES = ["DAWSFRIEND", "DEWITT"];
// How many MORE redemptions each legacy code gets once it is moved into the
// table. Owner can raise this per code in the dashboard.
const LEGACY_NEW_REDEMPTIONS = 10;

export function normalizeCode(raw: string): string {
  return (raw || "").trim().toUpperCase().slice(0, 64);
}

function liveAppsFrom(granted: Doc<"couponCodes">["grantedApps"]): LiveApp[] {
  const apps = (granted ?? []).filter((a): a is LiveApp =>
    (LIFETIME_CODE_APPS as readonly string[]).includes(a)
  );
  return apps.length > 0 ? apps : [...LIFETIME_CODE_APPS];
}

type CheckResult =
  | { ok: true; coupon: Doc<"couponCodes">; grantedApps: LiveApp[] }
  | { ok: false; reason: string };

function check(coupon: Doc<"couponCodes"> | null, now: number): CheckResult {
  if (!coupon) return { ok: false, reason: "That code isn't valid." };
  if (!coupon.active) return { ok: false, reason: "That code is no longer active." };
  if (coupon.expiresAt && coupon.expiresAt < now) return { ok: false, reason: "That code has expired." };
  if (coupon.usageLimit !== undefined && coupon.usageCount >= coupon.usageLimit) {
    return { ok: false, reason: "That code has been used up." };
  }
  if (coupon.type !== "lifetime") return { ok: false, reason: "That code isn't valid." };
  return { ok: true, coupon, grantedApps: liveAppsFrom(coupon.grantedApps) };
}

async function findRow(ctx: QueryCtx, code: string) {
  return ctx.db
    .query("couponCodes")
    .withIndex("by_code", (q) => q.eq("code", code))
    .first();
}

/** Read-only check (no row is created, nothing is consumed). */
export async function peekLifetimeCode(
  ctx: QueryCtx,
  rawCode: string
): Promise<{ ok: true; grantedApps: LiveApp[] } | { ok: false; reason: string }> {
  const code = normalizeCode(rawCode);
  if (!code) return { ok: false, reason: "Enter a code." };
  const row = await findRow(ctx, code);
  // A legacy code not yet moved into the table is valid; it gets its row
  // and cap on first redeem.
  if (!row && LEGACY_LIFETIME_CODES.includes(code)) {
    return { ok: true, grantedApps: [...LIFETIME_CODE_APPS] };
  }
  const result = check(row, Date.now());
  return result.ok ? { ok: true, grantedApps: result.grantedApps } : result;
}

/**
 * Validate a code and consume one use, atomically (Convex mutations are
 * serialised, so two parents can't both take the last use). Moves a legacy
 * code into the table first if needed.
 */
export async function claimLifetimeCode(ctx: MutationCtx, rawCode: string): Promise<CheckResult> {
  const code = normalizeCode(rawCode);
  if (!code) return { ok: false, reason: "Enter a code." };
  const now = Date.now();

  let row = await findRow(ctx, code);
  if (!row && LEGACY_LIFETIME_CODES.includes(code)) {
    // Count earlier redemptions so the cap means "N more", not "N total".
    // users is small (hundreds), so a filtered scan is fine here.
    const earlier = await ctx.db
      .query("users")
      .filter((q) => q.eq(q.field("couponCode"), code))
      .collect();
    const id = await ctx.db.insert("couponCodes", {
      code,
      type: "lifetime",
      grantedApps: [...LIFETIME_CODE_APPS],
      usageLimit: earlier.length + LEGACY_NEW_REDEMPTIONS,
      usageCount: earlier.length,
      active: true,
      description: "Legacy friends-and-family lifetime code (moved from hardcoded list 2026-11-29)",
      createdAt: now,
    });
    row = await ctx.db.get(id);
  }

  const result = check(row, now);
  if (!result.ok) return result;
  await ctx.db.patch(result.coupon._id, { usageCount: result.coupon.usageCount + 1 });
  return result;
}
