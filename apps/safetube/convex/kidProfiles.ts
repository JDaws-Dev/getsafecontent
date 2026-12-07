import { v } from "convex/values";
import { mutation, query, internalMutation, type MutationCtx } from "./_generated/server";
import type { DataModel, Id } from "./_generated/dataModel";
import { requireOwner, requireProfileOwner } from "./identity";
import { hashPin, verifyPin, isHashedPin } from "./safeAuth";
import { signKidSession } from "./kidSession";

// PINs are 4 digits (10k combinations) — the lockout is the real defense,
// hashing removes the at-rest plaintext. See safeAuth.ts.
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCK_MS = 5 * 60 * 1000;

// Default icons and colors
const DEFAULT_ICONS = ['🦁', '🐻', '🐼', '🐨', '🐯', '🦊', '🐰', '🐸', '🦄', '🚀'];
const DEFAULT_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink'];

// Get all kid profiles for a user
export const getKidProfiles = query({
  args: { userId: v.id("users"), userToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "kidProfiles.getKidProfiles");
    const profiles = await ctx.db
      .query("kidProfiles")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();

    // Kids the parent removed on the main site stay hidden (history kept).
    return profiles.filter((p) => !p.hiddenByHub).sort((a, b) => a.createdAt - b.createdAt);
  },
});

/**
 * What a kid screen may see of a profile: enough to draw the picker and apply
 * the per-kid switches. NOT the parent's userId, the PIN (or its hash), lockout
 * counters, or legacy fields — this is served to anyone holding the family code.
 * Shared by getKidProfilesByFamilyCode and kidPass.redeemKidPass so a profile
 * looks the same whichever way the kid arrived.
 */
export function kidFacingProfile(p: DataModel["kidProfiles"]["document"]) {
  return {
    _id: p._id,
    name: p.name,
    icon: p.icon,
    avatar: p.avatar,
    color: p.color,
    photoUrl: p.photoUrl ?? null,
    hasPin: Boolean(p.pin),
    shortsEnabled: p.shortsEnabled,
    requestsEnabled: p.requestsEnabled,
    videoPaused: p.videoPaused,
  };
}

// Get kid profiles by family code (for kid access)
export const getKidProfilesByFamilyCode = query({
  args: { familyCode: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_familyCode", (q) => q.eq("familyCode", args.familyCode.toUpperCase()))
      .first();

    if (!user) return { profiles: [], isTrialExpired: false };

    // Check if trial has expired
    const isTrialExpired = user.subscriptionStatus === "trial" &&
      user.trialEndsAt &&
      Date.now() > user.trialEndsAt;

    // If trial is expired, return empty profiles so kids can't access
    if (isTrialExpired) {
      return { profiles: [], isTrialExpired: true };
    }

    // New trial whose parent hasn't confirmed their email: no kid sign-in yet
    // (a kid could otherwise make their own parent account).
    if (user.kidDoorHold) {
      return { profiles: [], isTrialExpired: false, confirmEmailPending: true };
    }

    const profiles = await ctx.db
      .query("kidProfiles")
      .withIndex("by_user", (q) => q.eq("userId", user._id))
      .collect();

    // Never ship the PIN (or its hash) or the parent's id to the kid client —
    // the kid side only needs to know whether a PIN gate exists. Verification
    // happens server-side via attemptKidPin.
    return {
      profiles: profiles
        .filter((p) => !p.hiddenByHub)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(kidFacingProfile),
      isTrialExpired: false,
    };
  },
});

// Create a new kid profile
export const createKidProfile = mutation({
  args: {
    userId: v.id("users"),
    name: v.string(),
    icon: v.optional(v.string()),
    color: v.optional(v.string()),
    shortsEnabled: v.optional(v.boolean()),
    maxVideosPerChannel: v.optional(v.number()),
    requestsEnabled: v.optional(v.boolean()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "kidProfiles.createKidProfile");
    // Get existing profiles to pick unique icon/color
    const existing = await ctx.db
      .query("kidProfiles")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();

    // Never make a second kid with the same name in one family (the hub sync
    // may already have created this kid). Reuse it.
    const wanted = args.name.trim().toLowerCase();
    const same = existing.find((p) => p.name.trim().toLowerCase() === wanted);
    if (same) return same._id;

    const usedIcons = new Set(existing.map((p) => p.icon));
    const usedColors = new Set(existing.map((p) => p.color));

    // Pick first unused icon or random
    const icon = args.icon || DEFAULT_ICONS.find((i) => !usedIcons.has(i)) || DEFAULT_ICONS[Math.floor(Math.random() * DEFAULT_ICONS.length)];
    const color = args.color || DEFAULT_COLORS.find((c) => !usedColors.has(c)) || DEFAULT_COLORS[Math.floor(Math.random() * DEFAULT_COLORS.length)];

    const profileId = await ctx.db.insert("kidProfiles", {
      userId: args.userId,
      name: args.name,
      icon,
      color,
      shortsEnabled: args.shortsEnabled ?? true, // default to true
      maxVideosPerChannel: args.maxVideosPerChannel ?? 5, // default to 5
      requestsEnabled: args.requestsEnabled ?? true, // default to true
      createdAt: Date.now(),
    });

    return profileId;
  },
});

// Shared server-side creation path with default icon/settings. Used by the
// onboarding HTTP endpoint and by familySync.apply when the hub knows a kid we
// don't. Plain function (not a registered Convex function) so mutations can
// call it directly without an extra scheduler hop.
export async function createKidProfileWithDefaults(
  ctx: MutationCtx,
  args: { userId: Id<"users">; name: string; color?: string | null }
): Promise<Id<"kidProfiles">> {
  // Get existing profiles to pick unique icon
  const existing = await ctx.db
    .query("kidProfiles")
    .withIndex("by_user", (q) => q.eq("userId", args.userId))
    .collect();

  const usedIcons = new Set(existing.map((p) => p.icon));

  // Pick first unused icon or random
  const icon = DEFAULT_ICONS.find((i) => !usedIcons.has(i)) || DEFAULT_ICONS[Math.floor(Math.random() * DEFAULT_ICONS.length)];
  const color = args.color || "blue";

  return await ctx.db.insert("kidProfiles", {
    userId: args.userId,
    name: args.name,
    icon,
    color,
    shortsEnabled: true,
    maxVideosPerChannel: 5,
    requestsEnabled: true,
    createdAt: Date.now(),
  });
}

// Internal mutation to create kid profile (used by HTTP endpoint for onboarding)
export const createKidProfileInternal = internalMutation({
  args: {
    userId: v.id("users"),
    name: v.string(),
    color: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await createKidProfileWithDefaults(ctx, args);
  },
});

// Update a kid profile
export const updateKidProfile = mutation({
  args: {
    profileId: v.id("kidProfiles"),
    name: v.optional(v.string()),
    icon: v.optional(v.string()),
    color: v.optional(v.string()),
    shortsEnabled: v.optional(v.boolean()),
    videoPaused: v.optional(v.boolean()),
    maxVideosPerChannel: v.optional(v.number()),
    requestsEnabled: v.optional(v.boolean()),
    pin: v.optional(v.string()), // 4-digit PIN (or empty string to remove)
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireProfileOwner(ctx, args.userToken, args.profileId, "kidProfiles.updateKidProfile");
    const updates: Record<string, string | boolean | number | undefined> = {};
    if (args.name) updates.name = args.name;
    if (args.icon) updates.icon = args.icon;
    if (args.color) updates.color = args.color;
    if (args.shortsEnabled !== undefined) updates.shortsEnabled = args.shortsEnabled;
    if (args.videoPaused !== undefined) updates.videoPaused = args.videoPaused;
    if (args.maxVideosPerChannel !== undefined) updates.maxVideosPerChannel = args.maxVideosPerChannel;
    if (args.requestsEnabled !== undefined) updates.requestsEnabled = args.requestsEnabled;
    // Handle PIN: empty string removes it, otherwise store a PBKDF2 hash
    // (never plaintext). Removing/changing the PIN also clears lockout state.
    if (args.pin !== undefined) {
      updates.pin = args.pin === '' ? undefined : await hashPin(args.pin);
      updates.pinFailedAttempts = undefined;
      updates.pinLockedUntil = undefined;
    }

    if (Object.keys(updates).length > 0) {
      await ctx.db.patch(args.profileId, updates);
    }
  },
});

// (verifyKidPin — a public read-only PIN check — was removed: it never counted
// failed attempts, so it let anyone brute-force a 4-digit PIN. It had no
// callers; attemptKidPin below is the only PIN check.)

// Short-lived kid session for a profile that just proved itself (see
// kidSession.ts). Lets the cross-app switcher mint a kid pass for THIS kid only.
async function kidSessionFor(
  ctx: { db: MutationCtx["db"] },
  profile: { _id: Id<"kidProfiles">; userId: Id<"users"> },
): Promise<string | null> {
  const parent = await ctx.db.get(profile.userId);
  if (!parent?.familyCode || parent.kidDoorHold) return null;
  return await signKidSession({ fc: parent.familyCode, pid: profile._id });
}

// Verify a kid's PIN with lockout enforcement. 5 wrong attempts locks the
// profile's PIN entry for 5 minutes. Successful verification resets the
// counter and transparently upgrades legacy plaintext PINs to PBKDF2.
// On success also returns `kidSession` (see kidSessionFor).
export const attemptKidPin = mutation({
  args: {
    profileId: v.id("kidProfiles"),
    pin: v.string(),
  },
  handler: async (ctx, args) => {
    const profile = await ctx.db.get(args.profileId);
    if (!profile) return { valid: false, locked: false };
    // Parent hasn't confirmed their email yet: no kid sign-in.
    if ((await ctx.db.get(profile.userId))?.kidDoorHold) return { valid: false, locked: false };
    if (!profile.pin) {
      return { valid: true, locked: false, kidSession: await kidSessionFor(ctx, profile) };
    }

    const now = Date.now();
    if (profile.pinLockedUntil && profile.pinLockedUntil > now) {
      return {
        valid: false,
        locked: true,
        retryAfterSeconds: Math.ceil((profile.pinLockedUntil - now) / 1000),
      };
    }

    const valid = await verifyPin(args.pin, profile.pin);
    if (valid) {
      const patch: Record<string, unknown> = {
        pinFailedAttempts: 0,
        pinLockedUntil: undefined,
      };
      // Lazy migration: re-store legacy plaintext PINs as PBKDF2 hashes.
      if (!isHashedPin(profile.pin)) {
        patch.pin = await hashPin(args.pin);
      }
      await ctx.db.patch(args.profileId, patch);
      return { valid: true, locked: false, kidSession: await kidSessionFor(ctx, profile) };
    }

    const attempts = (profile.pinFailedAttempts ?? 0) + 1;
    const locked = attempts >= PIN_MAX_ATTEMPTS;
    await ctx.db.patch(args.profileId, {
      pinFailedAttempts: locked ? 0 : attempts,
      pinLockedUntil: locked ? now + PIN_LOCK_MS : undefined,
    });
    return {
      valid: false,
      locked,
      retryAfterSeconds: locked ? Math.ceil(PIN_LOCK_MS / 1000) : undefined,
    };
  },
});

// One-time migration: hash any legacy plaintext kid PINs. Idempotent —
// already-hashed PINs are skipped.
// Run: CONVEX_DEPLOYMENT=prod:rightful-rabbit-333 npx convex run kidProfiles:migrateKidPinsToHash
export const migrateKidPinsToHash = internalMutation({
  args: {},
  handler: async (ctx) => {
    let migrated = 0;
    const profiles = await ctx.db.query("kidProfiles").collect();
    for (const p of profiles) {
      if (p.pin && !isHashedPin(p.pin)) {
        await ctx.db.patch(p._id, { pin: await hashPin(p.pin) });
        migrated++;
      }
    }
    return { migrated };
  },
});

// Delete a kid profile and all their content
export const deleteKidProfile = mutation({
  args: { profileId: v.id("kidProfiles"), userToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireProfileOwner(ctx, args.userToken, args.profileId, "kidProfiles.deleteKidProfile");
    // Delete all approved channels
    const channels = await ctx.db
      .query("approvedChannels")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.profileId))
      .collect();
    for (const channel of channels) {
      await ctx.db.delete(channel._id);
    }

    // Delete all approved videos
    const videos = await ctx.db
      .query("approvedVideos")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.profileId))
      .collect();
    for (const video of videos) {
      await ctx.db.delete(video._id);
    }

    // Delete watch history
    const history = await ctx.db
      .query("watchHistory")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.profileId))
      .collect();
    for (const h of history) {
      await ctx.db.delete(h._id);
    }

    // Delete video requests
    const requests = await ctx.db
      .query("videoRequests")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.profileId))
      .collect();
    for (const req of requests) {
      await ctx.db.delete(req._id);
    }

    // Delete time limits
    const limits = await ctx.db
      .query("timeLimits")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.profileId))
      .collect();
    for (const lim of limits) {
      await ctx.db.delete(lim._id);
    }

    // Delete the profile
    await ctx.db.delete(args.profileId);
  },
});
