import { GenericDatabaseReader } from "convex/server";
import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { DataModel, Id } from "./_generated/dataModel";
import { verifyMarketingToken } from "./safeAuth";

type Db = GenericDatabaseReader<DataModel>;

/**
 * SafeStudy server-side identity — the ONLY trustworthy answer to "who is
 * calling." Every parent-facing mutation/query that touches a user-owned record
 * must resolve identity here and check ownership, NOT trust a client-supplied
 * `userId`/`kidProfileId` (which any caller can forge — the IDOR this fixes).
 *
 * Mirrors SafeReads' proven pattern (see apps/safereads/convex/identity.ts).
 * Parents authenticate with a Marketing Central JWT (the `safestudy_jwt` the
 * frontend already holds). The KID path (KidSearch) authenticates by family code
 * with no parent token — those calls intentionally stay on `requireOwnerSoft`
 * (warn + allow) until kids get their own scoped session token in a later phase.
 */

// JWT verification lives in the shared toolkit (convex/safeAuth.ts, vendored
// from packages/safe-auth) so it's byte-identical across every app. It returns
// the verified { marketingUserId, email, familyCode?, entitledApps? } — the
// familyCode claim is the unified family code (docs/UNIFIED-IDENTITY.md).

// Thin wrapper that supplies SafeStudy's mirrored secret.
function verifyToken(token: string | undefined) {
  return verifyMarketingToken(token, process.env.MARKETING_JWT_SECRET);
}

type UserRow = DataModel["users"]["document"];

/**
 * Verify the caller's Marketing JWT and resolve it to the SafeStudy `users`
 * row by email (the verified claim — never a client arg). Returns null when
 * there's no/invalid token or no matching row. Never throws.
 */
export async function resolveStudyIdentity(
  ctx: { db: Db },
  userToken?: string,
): Promise<UserRow | null> {
  if (!userToken) return null;
  const verified = await verifyToken(userToken);
  if (!verified) return null;
  const row = await ctx.db
    .query("users")
    .withIndex("email", (q) => q.eq("email", verified.email))
    .first();
  return row ?? null;
}

/**
 * Assert the authenticated caller owns `ownerId`; return the caller's verified
 * user id. Hard version — use once the frontend threads tokens everywhere.
 */
export async function requireOwner(
  ctx: { db: Db },
  userToken: string | undefined,
  ownerId: Id<"users">,
  _label?: string, // accepted for call-site parity with requireOwnerSoft
): Promise<Id<"users">> {
  const me = await resolveStudyIdentity(ctx, userToken);
  if (!me) throw new Error("Please sign in again.");
  if (me._id !== ownerId) throw new Error("You don't have access to that.");
  return me._id;
}

/**
 * Additive-migration variant: enforce ownership ONLY when a token is supplied.
 * When no token is present (old frontend build still in flight, or the kid-side
 * family-code path) it logs the unverified access and allows it, so nothing
 * breaks while the frontend is updated to pass `userToken`. When a token IS
 * supplied it is fully enforced — so an attacker can't downgrade by omitting the
 * token AND we get telemetry on how many real calls are still tokenless before
 * we flip to hard `requireOwner`.
 */
export async function requireOwnerSoft(
  ctx: { db: Db },
  userToken: string | undefined,
  ownerId: Id<"users">,
  label: string,
): Promise<void> {
  if (!userToken) {
    console.warn(`[safestudy auth] UNVERIFIED ${label} for user ${ownerId} (no token; pre-migration)`);
    return;
  }
  await requireOwner(ctx, userToken, ownerId);
}

/**
 * Ownership check keyed by a kid profile: resolves the profile's owning userId
 * then soft-enforces. Returns the profile (or null if it doesn't exist) so the
 * caller can avoid a second db.get. Safe for kid-path callers (no token = allow).
 */
export async function requireProfileOwnerSoft(
  ctx: { db: Db },
  userToken: string | undefined,
  kidProfileId: Id<"kidProfiles">,
  label: string,
): Promise<DataModel["kidProfiles"]["document"] | null> {
  const profile = await ctx.db.get(kidProfileId);
  if (!profile) return null;
  await requireOwnerSoft(ctx, userToken, profile.userId, label);
  return profile;
}

/**
 * Hard variant of requireProfileOwnerSoft — REQUIRES a valid parent token that
 * owns the profile. Use on parent-only endpoints (the parent dashboard always
 * passes `userToken`); do NOT use on kid-path endpoints, which have no parent
 * token. `label` is accepted for call-site parity and used in the not-found error.
 */
export async function requireProfileOwner(
  ctx: { db: Db },
  userToken: string | undefined,
  kidProfileId: Id<"kidProfiles">,
  label: string,
): Promise<DataModel["kidProfiles"]["document"]> {
  const profile = await ctx.db.get(kidProfileId);
  if (!profile) throw new Error(`That profile doesn't exist (${label}).`);
  await requireOwner(ctx, userToken, profile.userId);
  return profile;
}

/**
 * Pull the authoritative family code from the verified login token onto the
 * local `users` row. The frontend calls this on login so SafeStudy always
 * tracks Central's one canonical code (docs/UNIFIED-IDENTITY.md) — replacing
 * the local `generateUniqueFamilyCode()` fallback that caused drift. Idempotent;
 * no-op when unchanged. Requires MARKETING_JWT_SECRET to be set, else
 * verification fails closed and this throws (frontend treats as "log in again").
 */
export const syncIdentityFromToken = mutation({
  args: { userToken: v.string() },
  handler: async (ctx, args) => {
    const verified = await verifyToken(args.userToken);
    if (!verified) throw new Error("Please sign in again.");
    const row = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", verified.email))
      .first();
    if (!row) return { synced: false as const };
    if (verified.familyCode && verified.familyCode !== row.familyCode) {
      await ctx.db.patch(row._id, { familyCode: verified.familyCode });
      return { synced: true as const, familyCode: verified.familyCode, changed: true };
    }
    return { synced: true as const, familyCode: row.familyCode ?? null, changed: false };
  },
});

/**
 * Kid-path pairing check: does this kid profile belong to the family with this
 * family code? The kid screen knows both (the code it was opened with and the
 * kid that was picked), so requiring the pair means a kid profile id on its
 * own (from a log, a shared link, a guessed id) is not enough to read a kid's
 * data. Returns the profile, or null when the pair doesn't match. Never throws.
 *
 * This is NOT authentication — the family code is the kid door's only secret
 * until kids get their own scoped session token.
 */
export async function profileForFamilyCode(
  ctx: { db: Db },
  familyCode: string,
  kidProfileId: Id<"kidProfiles">,
): Promise<DataModel["kidProfiles"]["document"] | null> {
  const code = familyCode.toUpperCase().trim();
  if (!code) return null;
  const profile = await ctx.db.get(kidProfileId);
  if (!profile) return null;
  const owner = await ctx.db.get(profile.userId);
  if (!owner || !owner.familyCode || owner.familyCode.toUpperCase() !== code) return null;
  return profile;
}
