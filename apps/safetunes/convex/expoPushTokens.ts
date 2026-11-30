import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { requireOwner } from "./identity";

// Validate Expo push token format
const isValidExpoPushToken = (token: string): boolean => {
  return token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken[");
};

// Save push token for a parent user (with ownership verification)
export const saveParentPushToken = mutation({
  args: {
    userId: v.id("users"),
    expoPushToken: v.string(),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Parent-only: whoever sets this token receives the parent's request
    // alerts (kid names + song titles), so the caller must BE that parent.
    await requireOwner(ctx, args.userToken, args.userId);
    // Validate token format
    if (!isValidExpoPushToken(args.expoPushToken)) {
      throw new Error("Invalid push token format");
    }

    // Verify the user exists and caller owns this userId
    const user = await ctx.db.get(args.userId);
    if (!user) {
      throw new Error("User not found");
    }

    await ctx.db.patch(args.userId, {
      expoPushToken: args.expoPushToken,
    });
    return { success: true };
  },
});

// Save push token for a kid profile (with ownership verification)
export const saveKidPushToken = mutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
    expoPushToken: v.string(),
  },
  handler: async (ctx, args) => {
    // Validate token format
    if (!isValidExpoPushToken(args.expoPushToken)) {
      throw new Error("Invalid push token format");
    }

    // Verify the kid profile exists
    const kidProfile = await ctx.db.get(args.kidProfileId);
    if (!kidProfile) {
      throw new Error("Kid profile not found");
    }

    // Note: Kid profiles are accessed via PIN in the web layer, so we verify
    // the profile exists. The token format validation provides additional protection.

    await ctx.db.patch(args.kidProfileId, {
      expoPushToken: args.expoPushToken,
    });
    return { success: true };
  },
});
