import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { resolveTunesIdentity } from "../identity";
import { checkRateLimit } from "../rateLimit";

/**
 * Gate for the paid OpenAI actions (search, recommendations, song and album
 * reviews). Only signed-in parents may call them, and cache misses (the calls
 * that cost money) are capped per parent per hour. Kid screens never call these.
 */
export const aiGate = internalMutation({
  args: { userToken: v.optional(v.string()), billable: v.boolean() },
  handler: async (ctx, args) => {
    const me = await resolveTunesIdentity(ctx, args.userToken);
    if (!me) throw new Error("Please sign in again.");
    if (args.billable) {
      const r = await checkRateLimit(ctx, `ai:${me._id}`, "ai");
      if (r.limited) {
        throw new Error("You've used a lot of AI reviews this hour. Please try again in a little while.");
      }
    }
    return null;
  },
});
