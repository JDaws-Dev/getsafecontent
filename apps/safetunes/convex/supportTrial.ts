import { v } from "convex/values";
import { internalMutation } from "./_generated/server";

/**
 * Support: move a trial's end date (e.g. a goodwill extension). Operator-only.
 * Status stays "trial". Fields set here: subscriptionEndsAt (SafeTunes' trial end; see trialExpiration.ts)
 */
export const extendTrial = internalMutation({
  args: { email: v.string(), until: v.number() },
  handler: async (ctx, { email, until }) => {
    const u = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email.toLowerCase().trim())).first();
    if (!u) return { ok: false, reason: "not found" };
    if (u.subscriptionStatus !== "trial" && u.subscriptionStatus !== "expired") return { ok: false, reason: "status " + u.subscriptionStatus };
    await ctx.db.patch(u._id, { subscriptionStatus: "trial", subscriptionEndsAt: until } as any);
    return { ok: true, status: "trial", until: new Date(until).toISOString() };
  },
});
