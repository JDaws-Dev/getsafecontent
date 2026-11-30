import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { requireOwner, requireProfileOwner } from "./identity";
import { evaluateTimeLimit } from "./timeLimits";
import { approvedChannelFor, isPlayableWith, loadKidApprovals } from "./playability";

// Record a video watch
//
// Time accounting fails OPEN: the row is always written so the minutes count,
// even for a video that isn't (or is no longer) approved. Safety fails CLOSED
// on READ instead — getWatchHistory only returns rows that are playable right
// now, so recording an arbitrary videoId can't plant it in "Recently Watched".
export const recordWatch = mutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
    videoId: v.string(),
    title: v.string(),
    thumbnailUrl: v.string(),
    channelTitle: v.string(),
    channelId: v.optional(v.string()),
    watchDurationSeconds: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // Pin the channel at record time when we can place the video, so later
    // reads don't depend on the title fallback.
    const approvals = await loadKidApprovals(ctx, args.kidProfileId);
    const channelId =
      approvedChannelFor(approvals, args) ?? args.channelId ?? undefined;
    const playable = isPlayableWith(approvals, args);

    const watchId = await ctx.db.insert("watchHistory", {
      kidProfileId: args.kidProfileId,
      videoId: args.videoId,
      title: args.title,
      thumbnailUrl: args.thumbnailUrl,
      channelTitle: args.channelTitle,
      channelId,
      watchedAt: Date.now(),
      // Never trust a client-supplied starting duration: it would let a caller
      // book (or, with negatives, erase) minutes in one call. Duration only
      // grows through updateWatchDuration, which clamps to elapsed time.
      watchDurationSeconds: 0,
    });
    if (!playable) {
      console.warn(`[safetube] recordWatch for unapproved video ${args.videoId} (kid ${args.kidProfileId})`);
    }

    // We record FIRST and never reject, even when the kid is over their cap.
    // Rejecting here would be self-defeating: unrecorded minutes don't count
    // toward the daily total, so blocking the write would make the limit easier
    // to exceed. Enforcement lives in videos.getPlayableContent, which stops
    // serving watchable content. This flag just lets the player react promptly
    // instead of waiting for the next canWatch poll.
    const timeStatus = await evaluateTimeLimit(ctx, args.kidProfileId);

    // Returned as an object; callers that only need the id read `.watchId`.
    return { watchId, blocked: !timeStatus.canWatch, timeStatus, playable };
  },
});

// Grace on top of wall-clock time since the row was written, for clock skew
// and the gap between recordWatch landing and the player's own timer starting.
const WATCH_DURATION_SLACK_SECONDS = 60;

// Update watch duration (called when video ends or is stopped)
//
// Unauthenticated kid-path call, so it is constrained instead: the value is
// clamped to 0..(time since the watch started + slack) and may only GROW. A
// caller can no longer zero out or shrink today's minutes to dodge the daily
// limit. When kidProfileId is passed it must match the row.
export const updateWatchDuration = mutation({
  args: {
    watchId: v.id("watchHistory"),
    watchDurationSeconds: v.number(),
    kidProfileId: v.optional(v.id("kidProfiles")),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.watchId);
    if (!row) return;
    if (args.kidProfileId && args.kidProfileId !== row.kidProfileId) {
      throw new Error("That video belongs to a different profile.");
    }
    if (!Number.isFinite(args.watchDurationSeconds)) return;

    const maxSeconds = Math.max(
      0,
      Math.floor((Date.now() - row.watchedAt) / 1000) + WATCH_DURATION_SLACK_SECONDS,
    );
    const next = Math.min(Math.max(0, Math.round(args.watchDurationSeconds)), maxSeconds);
    if (next <= (row.watchDurationSeconds ?? 0)) return; // only ever increases

    await ctx.db.patch(args.watchId, { watchDurationSeconds: next });
  },
});

// Get recent watch history for a kid (kid-facing "Recently Watched").
// Only returns videos that are still playable for this kid, so a video or
// channel the parent removed can't be replayed from history.
export const getWatchHistory = query({
  args: {
    kidProfileId: v.id("kidProfiles"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit || 50;

    // Over-fetch so filtering out revoked rows doesn't starve the list.
    const history = await ctx.db
      .query("watchHistory")
      .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", args.kidProfileId))
      .order("desc")
      .take(Math.min(limit * 4, 200));

    const approvals = await loadKidApprovals(ctx, args.kidProfileId);
    return history.filter((h) => isPlayableWith(approvals, h)).slice(0, limit);
  },
});

// Get watch history for all kids of a user (for parent dashboard).
// Parent-only: this was an open read of any family's viewing history by userId.
export const getWatchHistoryForUser = query({
  args: {
    userId: v.id("users"),
    limit: v.optional(v.number()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "watchHistory.getWatchHistoryForUser");
    const limit = Math.min(Math.max(1, args.limit || 100), 500);

    // Get all kid profiles for this user
    const kidProfiles = await ctx.db
      .query("kidProfiles")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();

    if (kidProfiles.length === 0) return [];

    // Get watch history for each kid
    const allHistory = [];
    for (const profile of kidProfiles) {
      const history = await ctx.db
        .query("watchHistory")
        .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", profile._id))
        .order("desc")
        .take(Math.ceil((limit * 2) / kidProfiles.length)); // Fetch extra to account for filtered items

      // Add kid profile info to each entry, filtering out "Unknown Channel" entries
      allHistory.push(
        ...history
          .filter((h) => h.channelTitle !== "Unknown Channel")
          .map((h) => ({
            ...h,
            kidName: profile.name,
            kidIcon: profile.icon,
            kidColor: profile.color,
          }))
      );
    }

    // Sort all by watchedAt and limit
    return allHistory
      .sort((a, b) => b.watchedAt - a.watchedAt)
      .slice(0, limit);
  },
});

// Get watch stats for a kid (total watch time, most watched, etc.)
// Parent-only (no client callers today; kept public for the dashboard, gated).
export const getWatchStats = query({
  args: {
    kidProfileId: v.id("kidProfiles"),
    daysBack: v.optional(v.number()), // Default 7 days
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireProfileOwner(ctx, args.userToken, args.kidProfileId, "watchHistory.getWatchStats");
    const daysBack = args.daysBack || 7;
    const cutoffTime = Date.now() - daysBack * 24 * 60 * 60 * 1000;

    const history = await ctx.db
      .query("watchHistory")
      .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", args.kidProfileId))
      .filter((q) => q.gte(q.field("watchedAt"), cutoffTime))
      .collect();

    // Calculate stats
    const totalWatchTimeSeconds = history.reduce(
      (sum, h) => sum + (h.watchDurationSeconds || 0),
      0
    );
    const totalVideosWatched = history.length;

    // Most watched videos (by count)
    const videoWatchCounts: Record<string, { count: number; title: string; thumbnailUrl: string; channelTitle: string }> = {};
    for (const h of history) {
      if (!videoWatchCounts[h.videoId]) {
        videoWatchCounts[h.videoId] = {
          count: 0,
          title: h.title,
          thumbnailUrl: h.thumbnailUrl,
          channelTitle: h.channelTitle,
        };
      }
      videoWatchCounts[h.videoId].count++;
    }

    const mostWatched = Object.entries(videoWatchCounts)
      .sort(([, a], [, b]) => b.count - a.count)
      .slice(0, 5)
      .map(([videoId, data]) => ({
        videoId,
        ...data,
      }));

    // Watch time by day
    const watchTimeByDay: Record<string, number> = {};
    for (const h of history) {
      const day = new Date(h.watchedAt).toDateString();
      watchTimeByDay[day] = (watchTimeByDay[day] || 0) + (h.watchDurationSeconds || 0);
    }

    return {
      totalWatchTimeSeconds,
      totalVideosWatched,
      mostWatched,
      watchTimeByDay,
      daysBack,
    };
  },
});

// Get today's watch time for a kid (for time limits).
// Internal-only: no client callers. The kid screen gets its remaining minutes
// from timeLimits.canWatch, which returns only numbers.
export const getTodayWatchTime = internalQuery({
  args: { kidProfileId: v.id("kidProfiles") },
  handler: async (ctx, args) => {
    // Get start of today (midnight local time - we use UTC for simplicity)
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

    const history = await ctx.db
      .query("watchHistory")
      .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", args.kidProfileId))
      .filter((q) => q.gte(q.field("watchedAt"), startOfToday))
      .collect();

    const totalSeconds = history.reduce(
      (sum, h) => sum + (h.watchDurationSeconds || 0),
      0
    );

    return {
      totalSeconds,
      totalMinutes: Math.round(totalSeconds / 60),
      videosWatched: history.length,
    };
  },
});

// Get recent watch history across all kids (for Kids Dashboard overview).
// Parent-only: was an open read of any family's history by userId.
export const getRecentHistory = query({
  args: {
    userId: v.id("users"),
    limit: v.optional(v.number()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "watchHistory.getRecentHistory");
    const limit = Math.min(Math.max(1, args.limit || 10), 200);

    // Get all kid profiles for this user
    const kidProfiles = await ctx.db
      .query("kidProfiles")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();

    if (kidProfiles.length === 0) return [];

    // Collect all history across kids
    const allHistory = [];
    for (const profile of kidProfiles) {
      const history = await ctx.db
        .query("watchHistory")
        .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", profile._id))
        .order("desc")
        .take(limit * 2); // Fetch extra to account for filtered items

      // Filter out "Unknown Channel" entries
      allHistory.push(...history.filter(h => h.channelTitle !== "Unknown Channel"));
    }

    // Sort by watchedAt and limit
    return allHistory
      .sort((a, b) => b.watchedAt - a.watchedAt)
      .slice(0, limit);
  },
});

// Remove watch history entries with "Unknown Channel" (cleanup bad data)
export const removeUnknownChannelHistory = internalMutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
  },
  handler: async (ctx, args) => {
    const history = await ctx.db
      .query("watchHistory")
      .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", args.kidProfileId))
      .filter((q) => q.eq(q.field("channelTitle"), "Unknown Channel"))
      .collect();

    for (const h of history) {
      await ctx.db.delete(h._id);
    }

    return { deleted: history.length };
  },
});

// Remove watch history for a specific video (called when video is removed from library)
export const removeVideoFromHistory = internalMutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
    videoId: v.string(),
  },
  handler: async (ctx, args) => {
    // Find all watch history entries for this video
    const history = await ctx.db
      .query("watchHistory")
      .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", args.kidProfileId))
      .filter((q) => q.eq(q.field("videoId"), args.videoId))
      .collect();

    // Delete them all
    for (const h of history) {
      await ctx.db.delete(h._id);
    }

    return { deleted: history.length };
  },
});

// Clear old watch history (optional - for cleanup)
export const clearOldHistory = internalMutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
    daysToKeep: v.number(),
  },
  handler: async (ctx, args) => {
    const cutoffTime = Date.now() - args.daysToKeep * 24 * 60 * 60 * 1000;

    const oldHistory = await ctx.db
      .query("watchHistory")
      .withIndex("by_kid_recent", (q) => q.eq("kidProfileId", args.kidProfileId))
      .filter((q) => q.lt(q.field("watchedAt"), cutoffTime))
      .collect();

    for (const h of oldHistory) {
      await ctx.db.delete(h._id);
    }

    return { deleted: oldHistory.length };
  },
});
