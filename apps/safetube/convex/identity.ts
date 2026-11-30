import { GenericDatabaseReader } from "convex/server";
import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { DataModel, Id } from "./_generated/dataModel";
import { verifyMarketingToken } from "./safeAuth";

type Db = GenericDatabaseReader<DataModel>;

/**
 * SafeTube server-side identity — the ONLY trustworthy answer to "who is
 * calling." Every parent-facing mutation/query that touches a user-owned record
 * must resolve identity here and check ownership, NOT trust a client-supplied
 * `userId`/`kidProfileId` (which any caller can forge — the IDOR this fixes).
 *
 * Mirrors SafeReads / SafeStudy / SafeTunes (see apps/safereads/convex/identity.ts).
 * Parents authenticate with a Marketing Central JWT (the `safetube_jwt` the
 * frontend already holds). The KID path (KidPlayer) authenticates by family code
 * with no parent token — those calls intentionally stay on `requireOwnerSoft`
 * (warn + allow) until kids get their own scoped session token in a later phase.
 */

// Thin wrapper that supplies SafeTube's mirrored secret.
function verifyToken(token: string | undefined) {
  return verifyMarketingToken(token, process.env.MARKETING_JWT_SECRET);
}

type UserRow = DataModel["users"]["document"];

/**
 * Verify the caller's Marketing JWT and resolve it to the SafeTube `users` row
 * by email (the verified claim — never a client arg). Returns null when there's
 * no/invalid token or no matching row. Never throws.
 */
export async function resolveTubeIdentity(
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
  const me = await resolveTubeIdentity(ctx, userToken);
  if (!me) throw new Error("Please sign in again.");
  if (me._id !== ownerId) throw new Error("You don't have access to that.");
  return me._id;
}

/**
 * Additive-migration variant: enforce ownership ONLY when a token is supplied.
 * No token (old frontend build, or the kid-side family-code path) → log + allow,
 * so nothing breaks while the frontend is updated to pass `userToken`. With a
 * token it is fully enforced (an attacker can't downgrade by omitting it), and
 * we get telemetry on remaining tokenless calls before flipping to hard
 * `requireOwner`.
 */
export async function requireOwnerSoft(
  ctx: { db: Db },
  userToken: string | undefined,
  ownerId: Id<"users">,
  label: string,
): Promise<void> {
  if (!userToken) {
    console.warn(`[safetube auth] UNVERIFIED ${label} for user ${ownerId} (no token; pre-migration)`);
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
 * owns the profile. Use on parent-only endpoints; NOT on kid-path endpoints.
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
 * local `users` row. The frontend calls this on login so SafeTube always tracks
 * Central's one canonical code (docs/UNIFIED-IDENTITY.md) — replacing the local
 * generators that caused drift. Idempotent; no-op when unchanged. Requires
 * MARKETING_JWT_SECRET to be set, else verification fails closed and this throws
 * (frontend treats as "log in again").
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
 * Assert every kid profile in `kidProfileIds` exists and belongs to `ownerId`.
 * Call AFTER requireOwner(ctx, token, ownerId): requireOwner proves who the
 * caller is, this proves the kids they named are theirs. Without it a signed-in
 * parent could write content onto another family's kid by passing that kid's id.
 */
export async function requireKidsOwnedBy(
  ctx: { db: Db },
  ownerId: Id<"users">,
  kidProfileIds: Id<"kidProfiles">[],
): Promise<void> {
  for (const kidProfileId of kidProfileIds) {
    const profile = await ctx.db.get(kidProfileId);
    if (!profile || profile.userId !== ownerId) {
      throw new Error("You don't have access to that.");
    }
  }
}

/**
 * For ACTIONS (no ctx.db): verify the parent's Marketing JWT and return its
 * verified email. Throws "Please sign in again." when missing/invalid.
 */
export async function requireParentToken(userToken: string | undefined): Promise<{ email: string }> {
  const verified = await verifyToken(userToken);
  if (!verified || !verified.email) throw new Error("Please sign in again.");
  return { email: verified.email };
}
