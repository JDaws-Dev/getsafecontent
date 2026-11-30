import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireOwner, requireParentToken, resolveTubeIdentity } from "./identity";

// Generate a random 6-character family code
function generateFamilyCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Removed confusing chars
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

// Get user by email. Internal-only: no client callers; as a public query it
// returned any family's full row to anyone who knew the email.
export const getUserByEmail = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();

    if (!user) return null;

    // Check if trial has expired
    const isTrialExpired = user.subscriptionStatus === "trial" &&
      user.trialEndsAt &&
      Date.now() > user.trialEndsAt;

    return {
      ...user,
      isTrialExpired,
    };
  },
});

// Create or sync user from auth
// Can also apply promo code to grant lifetime access
//
// Signed-in parent only: the email comes from the verified login token. As an
// open mutation it created trial rows (and sent welcome emails) for any address,
// and applied a lifetime promo code to any existing account by email.
export const syncUser = mutation({
  args: {
    userToken: v.optional(v.string()),
    email: v.optional(v.string()), // ignored — the verified token decides
    name: v.optional(v.string()),
    promoCode: v.optional(v.string()),
  },
  handler: async (ctx, rawArgs) => {
    const { email } = await requireParentToken(rawArgs.userToken);
    const args = {
      email,
      name: rawArgs.name?.trim().slice(0, 100) || undefined,
      promoCode: rawArgs.promoCode,
    };
    // Valid lifetime promo codes
    const lifetimeCodes = ["DAWSFRIEND", "DEWITT"];
    const hasValidPromo = args.promoCode && lifetimeCodes.includes(args.promoCode.toUpperCase());

    // Check if user exists
    const existing = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();

    if (existing) {
      // If valid promo code provided, upgrade to lifetime
      if (hasValidPromo) {
        await ctx.db.patch(existing._id, {
          subscriptionStatus: "lifetime",
          couponCode: args.promoCode!.toUpperCase(),
        });
      }
      return existing._id;
    }

    // Generate unique family code
    let familyCode = generateFamilyCode();
    let attempts = 0;
    while (attempts < 10) {
      const codeExists = await ctx.db
        .query("users")
        .withIndex("by_familyCode", (q) => q.eq("familyCode", familyCode))
        .first();
      if (!codeExists) break;
      familyCode = generateFamilyCode();
      attempts++;
    }

    // Create new user with 7-day trial (or lifetime if valid promo code)
    const now = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

    const userId = await ctx.db.insert("users", {
      email: args.email,
      name: args.name,
      familyCode,
      subscriptionStatus: hasValidPromo ? "lifetime" : "trial",
      couponCode: hasValidPromo ? args.promoCode!.toUpperCase() : undefined,
      trialEndsAt: hasValidPromo ? undefined : now + sevenDaysMs,
      onboardingCompleted: false,
      createdAt: now,
    });

    // Schedule welcome emails from backend (guarantees correct name from DB)
    await ctx.scheduler.runAfter(0, internal.emails.sendTrialSignupEmails, {
      userEmail: args.email,
      userName: args.name || "there",
    });

    return userId;
  },
});

// Get user by family code (for kid access)
export const getUserByFamilyCode = query({
  args: { familyCode: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_familyCode", (q) => q.eq("familyCode", args.familyCode.toUpperCase()))
      .first();

    if (!user) return null;

    // Kid path (anyone holding the code): the screen only needs "this family
    // exists". The parent's _id is not handed out.
    return {
      familyCode: user.familyCode,
    };
  },
});

// Set parent PIN
// Internal-only: no callers; as a public mutation anyone could overwrite any
// parent's PIN by userId.
export const setParentPin = internalMutation({
  args: {
    userId: v.id("users"),
    pinHash: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.userId, {
      parentPin: args.pinHash,
    });
  },
});

// Verify parent PIN
// Internal-only: no callers; as a public query it handed the stored PIN hash to
// anyone who knew a userId.
export const verifyParentPin = internalQuery({
  args: {
    userId: v.id("users"),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    return user?.parentPin || null;
  },
});

// Complete onboarding
export const completeOnboarding = mutation({
  args: {
    userId: v.id("users"),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "users.completeOnboarding");
    await ctx.db.patch(args.userId, {
      onboardingCompleted: true,
    });
  },
});

// Check if user needs onboarding
// Internal-only: no client callers (the pages read userSync.getSafeTubeUserByEmail).
export const checkOnboardingStatus = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();

    if (!user) return { needsOnboarding: false, user: null };

    return {
      needsOnboarding: !user.onboardingCompleted,
      user: {
        _id: user._id,
        email: user.email,
        name: user.name,
        familyCode: user.familyCode,
        onboardingCompleted: user.onboardingCompleted,
        subscriptionStatus: user.subscriptionStatus,
        trialEndsAt: user.trialEndsAt,
      },
    };
  },
});

// Set user timezone
// Parent-only: the timezone decides when "today" starts and when allowed
// hours apply, so an unauthenticated caller could shift a kid's bedtime or
// reset their daily minutes.
export const setTimezone = mutation({
  args: {
    userId: v.id("users"),
    timezone: v.string(),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "users.setTimezone");
    // Reject junk so a bad value can't break day/hour maths.
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: args.timezone });
    } catch {
      throw new Error("Unknown timezone.");
    }
    await ctx.db.patch(args.userId, {
      timezone: args.timezone,
    });
  },
});

// Get user timezone
// Internal-only: no client callers.
export const getTimezone = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId);
    return user?.timezone || null;
  },
});

// Grant lifetime subscription to a user by email (admin use)
// Internal-only: was a public mutation granting lifetime to any email. No callers.
export const grantLifetime = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();

    if (!user) {
      throw new Error(`User not found: ${args.email}`);
    }

    await ctx.db.patch(user._id, {
      subscriptionStatus: "lifetime",
      couponCode: "DAWSFRIEND",
      // Note: Don't patch trialEndsAt - leave it as is (undefined causes Convex error)
    });

    return { success: true, email: args.email };
  },
});

// Apply a promo code to unlock lifetime access (user-facing)
export const applyPromoCode = internalMutation({
  args: { userId: v.id("users"), promoCode: v.string() },
  handler: async (ctx, args) => {
    const lifetimeCodes = ["DAWSFRIEND", "DEWITT"];
    const codeUpper = args.promoCode.trim().toUpperCase();

    if (!lifetimeCodes.includes(codeUpper)) {
      return { success: false, error: "Invalid promo code" };
    }

    const user = await ctx.db.get(args.userId);
    if (!user) {
      return { success: false, error: "User not found" };
    }

    // Set to lifetime subscription - trialEndsAt set far in future to avoid expiration checks
    await ctx.db.patch(args.userId, {
      subscriptionStatus: "lifetime",
      couponCode: codeUpper,
      trialEndsAt: Date.now() + (365 * 100 * 24 * 60 * 60 * 1000), // 100 years from now
    });

    return { success: true };
  },
});

// Update user subscription status (called from Stripe webhook)
export const updateSubscriptionStatus = internalMutation({
  args: {
    email: v.string(),
    subscriptionStatus: v.string(),
    subscriptionId: v.string(),
    stripeCustomerId: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();

    if (!user) {
      throw new Error("User not found");
    }

    await ctx.db.patch(user._id, {
      subscriptionStatus: args.subscriptionStatus,
      subscriptionId: args.subscriptionId,
      stripeCustomerId: args.stripeCustomerId,
    });
  },
});

// Update user profile (name)
export const updateUser = mutation({
  args: {
    userId: v.id("users"),
    name: v.string(),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "users.updateUser");
    const user = await ctx.db.get(args.userId);
    if (!user) {
      throw new Error("User not found");
    }

    await ctx.db.patch(args.userId, {
      name: args.name.trim(),
    });

    return { success: true };
  },
});

// Update subscription by Stripe subscription ID (for webhook events that don't have email)
// Internal-only: Stripe webhook (stripe.ts) is the sole caller.
export const updateSubscriptionByStripeId = internalMutation({
  args: {
    subscriptionId: v.string(),
    subscriptionStatus: v.string(),
    subscriptionEndsAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_subscription", (q) => q.eq("subscriptionId", args.subscriptionId))
      .first();

    if (!user) {
      console.error("User not found for subscription:", args.subscriptionId);
      return;
    }

    const updates: Record<string, any> = {
      subscriptionStatus: args.subscriptionStatus,
    };

    // Only include subscriptionEndsAt if it's defined
    if (args.subscriptionEndsAt !== undefined) {
      updates.subscriptionEndsAt = args.subscriptionEndsAt;
    }

    await ctx.db.patch(user._id, updates);
  },
});

// Internal query to get user by email (used by HTTP endpoints)
export const getUserByEmailInternal = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();
  },
});

// Internal mutation to set subscription status by email (for admin HTTP endpoint)
// Creates user if they don't exist (for promo code signups from marketing site)
export const setSubscriptionStatusByEmailInternal = internalMutation({
  args: {
    email: v.string(),
    status: v.string(),
    stripeCustomerId: v.optional(v.string()),
    subscriptionId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    let user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();

    if (!user) {
      // Create new user with the specified status
      const userId = await ctx.db.insert("users", {
        email: args.email,
        subscriptionStatus: args.status,
        createdAt: Date.now(),
        stripeCustomerId: args.stripeCustomerId,
        subscriptionId: args.subscriptionId,
      });
      console.log(`[setSubscriptionStatus] Created new user with status ${args.status}: ${args.email}`);
      return { userId, email: args.email, status: args.status, created: true };
    }

    // Update existing user
    const updates: Record<string, string> = {
      subscriptionStatus: args.status,
    };

    if (args.stripeCustomerId) {
      updates.stripeCustomerId = args.stripeCustomerId;
    }
    if (args.subscriptionId) {
      updates.subscriptionId = args.subscriptionId;
    }

    await ctx.db.patch(user._id, updates);

    console.log(`[setSubscriptionStatus] Updated ${args.email} to ${args.status}`);
    return { userId: user._id, email: args.email, status: args.status, created: false };
  },
});

// Helper function to generate a unique family code
async function generateUniqueFamilyCodeInternal(ctx: any): Promise<string> {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Removed ambiguous chars: 0, O, I, 1
  let attempts = 0;

  while (attempts < 10) {
    let code = "";
    for (let i = 0; i < 6; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    const existing = await ctx.db
      .query("users")
      .withIndex("by_familyCode", (q: any) => q.eq("familyCode", code))
      .first();

    if (!existing) {
      return code;
    }
    attempts++;
  }

  throw new Error("Failed to generate unique family code after 10 attempts");
}

/**
 * Internal mutation to provision a user with both:
 * 1. User record (with subscription status)
 * 2. Auth credentials (password hash in authAccounts table)
 *
 * This is called by the /provisionUser HTTP endpoint.
 */
export const provisionUserInternal = internalMutation({
  args: {
    email: v.string(),
    passwordHash: v.optional(v.union(v.string(), v.null())), // Accepted but ignored (auth handled by Marketing)
    name: v.union(v.string(), v.null()),
    subscriptionStatus: v.string(),
    entitledToThisApp: v.boolean(),
    stripeCustomerId: v.union(v.string(), v.null()),
    subscriptionId: v.union(v.string(), v.null()),
    isOAuthUser: v.optional(v.boolean()), // Accepted but ignored (auth handled by Marketing)
    familyCode: v.optional(v.string()), // Optional: use shared family code across apps
  },
  handler: async (ctx, args) => {
    console.log(`[provisionUser] Starting for ${args.email} (OAuth: ${args.isOAuthUser ?? false})`);

    // 1. Check if user already exists
    const existingUser = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();

    let userId;
    let wasCreated = false;
    let familyCode: string;

    if (existingUser) {
      userId = existingUser._id;
      familyCode = existingUser.familyCode;

      const patch: Record<string, unknown> = {
        subscriptionStatus: args.entitledToThisApp
          ? args.subscriptionStatus
          : "inactive",
        stripeCustomerId: args.stripeCustomerId ?? existingUser.stripeCustomerId,
        subscriptionId: args.subscriptionId ?? existingUser.subscriptionId,
        name: args.name ?? existingUser.name,
      };
      if (args.familyCode && args.familyCode !== existingUser.familyCode) {
        patch.familyCode = args.familyCode;
        familyCode = args.familyCode;
      }
      await ctx.db.patch(userId, patch);

      console.log(`[provisionUser] Updated existing user: ${args.email}`);
    } else {
      // Use provided family code or generate a new one
      familyCode = args.familyCode || await generateUniqueFamilyCodeInternal(ctx);

      userId = await ctx.db.insert("users", {
        email: args.email,
        name: args.name ?? undefined,
        subscriptionStatus: args.entitledToThisApp
          ? args.subscriptionStatus
          : "inactive",
        familyCode,
        createdAt: Date.now(),
        stripeCustomerId: args.stripeCustomerId ?? undefined,
        subscriptionId: args.subscriptionId ?? undefined,
      });
      wasCreated = true;

      console.log(`[provisionUser] Created new user: ${args.email} with familyCode: ${familyCode}`);
    }

    // Auth is handled centrally by Marketing (JWT). No local authAccounts needed.

    return {
      success: true,
      userId: userId,
      familyCode,
      provisioned: wasCreated,
      updated: !wasCreated,
      authAccountCreated: false,
      authAccountUpdated: false,
      passwordConflict: false,
    };
  },
});

export const syncFamilyCodeByEmailInternal = internalMutation({
  args: {
    email: v.string(),
    code: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .first();
    if (!user) {
      return { found: false, familyCode: null, updated: false };
    }
    if (args.code) {
      await ctx.db.patch(user._id, { familyCode: args.code });
      return { found: true, familyCode: args.code, updated: true };
    }
    return { found: true, familyCode: user.familyCode ?? null, updated: false };
  },
});


/**
 * Parent tells us why they're cancelling (Settings -> Cancel Subscription).
 * The email itself is an internal action; this is the only public door to it,
 * and it sends the SIGNED-IN parent's own name/email — never a client-supplied
 * address — so it can't be used to spam the admin inbox as someone else.
 */
export const reportCancellationReason = mutation({
  args: {
    userToken: v.optional(v.string()),
    reason: v.string(),
    otherReason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const me = await resolveTubeIdentity(ctx, args.userToken);
    if (!me || !me.email) throw new Error("Please sign in again.");
    await ctx.scheduler.runAfter(0, internal.emails.sendCancellationReasonEmailInternal, {
      userEmail: me.email,
      userName: me.name || me.email,
      reason: args.reason.slice(0, 200),
      otherReason: args.otherReason ? args.otherReason.slice(0, 2000) : undefined,
    });
    return { success: true };
  },
});
