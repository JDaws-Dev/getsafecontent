import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { requireKidsOwnedBy, requireOwner, requireProfileOwner } from "./identity";
import { evaluateTimeLimit } from "./timeLimits";
import { reconcileKidContent } from "./playability";

// Get all approved videos for a kid (parent dashboard: ContentLibrary,
// YouTubeSearch). Parent-only: the kid side reads getPlayableContent.
export const getApprovedVideos = query({
  args: { kidProfileId: v.id("kidProfiles"), userToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireProfileOwner(ctx, args.userToken, args.kidProfileId, "videos.getApprovedVideos");
    const videos = await ctx.db
      .query("approvedVideos")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.kidProfileId))
      .collect();

    return videos.sort((a, b) => b.addedAt - a.addedAt);
  },
});

// Get approved videos from a specific channel
// Internal-only: no client callers (was a public, unauthenticated read).
export const getApprovedVideosByChannel = internalQuery({
  args: {
    kidProfileId: v.id("kidProfiles"),
    channelId: v.string(),
  },
  handler: async (ctx, args) => {
    const videos = await ctx.db
      .query("approvedVideos")
      .withIndex("by_channel", (q) =>
        q.eq("kidProfileId", args.kidProfileId).eq("channelId", args.channelId)
      )
      .collect();

    return videos.sort((a, b) => b.addedAt - a.addedAt);
  },
});

// Check if a video is approved for a kid
// Internal-only: no client callers.
export const isVideoApproved = internalQuery({
  args: {
    kidProfileId: v.id("kidProfiles"),
    videoId: v.string(),
  },
  handler: async (ctx, args) => {
    const video = await ctx.db
      .query("approvedVideos")
      .withIndex("by_video", (q) =>
        q.eq("kidProfileId", args.kidProfileId).eq("videoId", args.videoId)
      )
      .first();

    return !!video;
  },
});

// Add a single video to approved list
export const addApprovedVideo = mutation({
  args: {
    userId: v.id("users"),
    kidProfileId: v.id("kidProfiles"),
    videoId: v.string(),
    title: v.string(),
    thumbnailUrl: v.string(),
    channelId: v.string(),
    channelTitle: v.string(),
    duration: v.string(),
    durationSeconds: v.number(),
    madeForKids: v.boolean(),
    publishedAt: v.optional(v.string()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "videos.addApprovedVideo");
    await requireKidsOwnedBy(ctx, args.userId, [args.kidProfileId]);
    // Check if already approved
    const existing = await ctx.db
      .query("approvedVideos")
      .withIndex("by_video", (q) =>
        q.eq("kidProfileId", args.kidProfileId).eq("videoId", args.videoId)
      )
      .first();

    if (existing) {
      return existing._id;
    }

    // Create new
    const videoDocId = await ctx.db.insert("approvedVideos", {
      userId: args.userId,
      kidProfileId: args.kidProfileId,
      videoId: args.videoId,
      title: args.title,
      thumbnailUrl: args.thumbnailUrl,
      channelId: args.channelId,
      channelTitle: args.channelTitle,
      duration: args.duration,
      durationSeconds: args.durationSeconds,
      madeForKids: args.madeForKids,
      publishedAt: args.publishedAt,
      addedAt: Date.now(),
    });

    return videoDocId;
  },
});

// Add multiple videos at once (e.g., when adding a whole channel)
// Internal-only: no client callers (still owner-checked).
export const addApprovedVideos = internalMutation({
  args: {
    userId: v.id("users"),
    kidProfileId: v.id("kidProfiles"),
    videos: v.array(
      v.object({
        videoId: v.string(),
        title: v.string(),
        thumbnailUrl: v.string(),
        channelId: v.string(),
        channelTitle: v.string(),
        duration: v.string(),
        durationSeconds: v.number(),
        madeForKids: v.boolean(),
        publishedAt: v.optional(v.string()),
      })
    ),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "videos.addApprovedVideos");
    await requireKidsOwnedBy(ctx, args.userId, [args.kidProfileId]);
    const results = [];

    for (const video of args.videos) {
      // Check if already approved
      const existing = await ctx.db
        .query("approvedVideos")
        .withIndex("by_video", (q) =>
          q.eq("kidProfileId", args.kidProfileId).eq("videoId", video.videoId)
        )
        .first();

      if (existing) {
        results.push(existing._id);
        continue;
      }

      // Create new
      const videoDocId = await ctx.db.insert("approvedVideos", {
        userId: args.userId,
        kidProfileId: args.kidProfileId,
        videoId: video.videoId,
        title: video.title,
        thumbnailUrl: video.thumbnailUrl,
        channelId: video.channelId,
        channelTitle: video.channelTitle,
        duration: video.duration,
        durationSeconds: video.durationSeconds,
        madeForKids: video.madeForKids,
        publishedAt: video.publishedAt,
        addedAt: Date.now(),
      });

      results.push(videoDocId);
    }

    return results;
  },
});

// Add a video to multiple kid profiles at once
// Internal-only: the Chrome-extension HTTP action (extensionApi.ts) is the
// sole caller; it passes the parent's verified token through.
export const addVideoToMultipleKids = internalMutation({
  args: {
    userId: v.id("users"),
    kidProfileIds: v.array(v.id("kidProfiles")),
    videoId: v.string(),
    title: v.string(),
    thumbnailUrl: v.string(),
    channelId: v.string(),
    channelTitle: v.string(),
    duration: v.string(),
    durationSeconds: v.number(),
    madeForKids: v.boolean(),
    publishedAt: v.optional(v.string()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "videos.addVideoToMultipleKids");
    await requireKidsOwnedBy(ctx, args.userId, args.kidProfileIds);
    const results = [];

    for (const kidProfileId of args.kidProfileIds) {
      // Check if already approved
      const existing = await ctx.db
        .query("approvedVideos")
        .withIndex("by_video", (q) =>
          q.eq("kidProfileId", kidProfileId).eq("videoId", args.videoId)
        )
        .first();

      if (existing) {
        results.push(existing._id);
        continue;
      }

      // Create new
      const videoDocId = await ctx.db.insert("approvedVideos", {
        userId: args.userId,
        kidProfileId,
        videoId: args.videoId,
        title: args.title,
        thumbnailUrl: args.thumbnailUrl,
        channelId: args.channelId,
        channelTitle: args.channelTitle,
        duration: args.duration,
        durationSeconds: args.durationSeconds,
        madeForKids: args.madeForKids,
        isShort: args.durationSeconds <= 180, // YouTube Shorts are ≤3 minutes (180 seconds)
        publishedAt: args.publishedAt,
        addedAt: Date.now(),
      });

      results.push(videoDocId);
    }

    return results;
  },
});

// Remove a video from approved list.
//
// Also drops it from the kid's playlists and marks the kid's approved request
// for it "revoked" (unless it's still allowed via a fully approved channel), so
// it can't be replayed from My List / playlists. Watch history is KEPT: it is
// filtered out of the kid's "Recently Watched" on read, and deleting it used to
// erase today's minutes for that video (refunding screen time).
export const removeApprovedVideo = mutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
    videoId: v.string(),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireProfileOwner(ctx, args.userToken, args.kidProfileId, "videos.removeApprovedVideo");
    const video = await ctx.db
      .query("approvedVideos")
      .withIndex("by_video", (q) =>
        q.eq("kidProfileId", args.kidProfileId).eq("videoId", args.videoId)
      )
      .first();

    if (video) {
      await ctx.db.delete(video._id);
    }

    await reconcileKidContent(ctx, args.kidProfileId);
  },
});

// Clear ALL approved videos for a user (admin utility)
// Internal-only: no client callers.
export const clearAllApprovedVideosForUser = internalMutation({
  args: {
    userId: v.id("users"),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Get all approved videos for this user
    const videos = await ctx.db
      .query("approvedVideos")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();

    // Delete them all
    let deleted = 0;
    const kidIds = new Set<Id<"kidProfiles">>();
    for (const video of videos) {
      await ctx.db.delete(video._id);
      kidIds.add(video.kidProfileId);
      deleted++;
    }
    for (const kidProfileId of kidIds) {
      await reconcileKidContent(ctx, kidProfileId);
    }

    return { deleted };
  },
});

// Get all playable content for a kid (from both channels and individual videos)
// This is what the kid's player will use
export const getPlayableContent = query({
  args: { kidProfileId: v.id("kidProfiles") },
  handler: async (ctx, args) => {
    // SERVER-SIDE TIME LIMIT ENFORCEMENT.
    //
    // Previously the daily cap lived entirely in the client: KidPlayer read
    // timeLimits.canWatch and was trusted to stop. A tampered client — or a bug
    // like the shorts auto-advance one — just kept playing. This is the gate
    // that a client can't talk its way past: once the cap is hit the server
    // stops handing out watchable content, so there are no video ids to play.
    //
    // We deliberately do NOT block on watch RECORDING (see
    // watchHistory.recordWatch): refusing to record over-cap viewing would
    // under-count the day's minutes and make the cap easier to exceed, not
    // harder. Record everything, serve nothing.
    const timeStatus = await evaluateTimeLimit(ctx, args.kidProfileId);
    if (!timeStatus.canWatch) {
      // Same shape as the success path (plus the blocked flags) so callers
      // destructuring approvedChannelIds don't hit undefined.
      return {
        channels: [],
        videos: [],
        approvedChannelIds: [],
        blocked: true,
        blockedReason: timeStatus.reason,
        timeStatus,
      };
    }

    // Get all approved channels (full channel approvals)
    const fullChannels = await ctx.db
      .query("approvedChannels")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.kidProfileId))
      .collect();

    // Get all approved videos
    const videos = await ctx.db
      .query("approvedVideos")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.kidProfileId))
      .collect();

    // Get approved channel IDs for quick lookup
    const fullChannelIds = new Set(fullChannels.map((c) => c.channelId));

    // Build partial channels from videos that are NOT from fully approved channels
    const partialChannelMap: Record<string, {
      channelId: string;
      channelTitle: string;
      thumbnailUrl: string;
      videoCount: number;
      addedAt: number;
      isPartial: boolean;
    }> = {};

    for (const video of videos) {
      // Skip videos from fully approved channels
      if (fullChannelIds.has(video.channelId)) continue;

      if (!partialChannelMap[video.channelId]) {
        partialChannelMap[video.channelId] = {
          channelId: video.channelId,
          channelTitle: video.channelTitle,
          thumbnailUrl: video.thumbnailUrl, // Use first video's thumbnail
          videoCount: 0,
          addedAt: video.addedAt,
          isPartial: true,
        };
      }
      partialChannelMap[video.channelId].videoCount++;
      // Use the most recent addedAt
      if (video.addedAt > partialChannelMap[video.channelId].addedAt) {
        partialChannelMap[video.channelId].addedAt = video.addedAt;
      }
    }

    const partialChannels = Object.values(partialChannelMap);

    // Combine full and partial channels, marking full ones as isPartial: false
    // Kid path (no parent token): rows go out without the parent's userId.
    const allChannels = [
      ...fullChannels.map(({ userId: _userId, ...c }) => ({ ...c, isPartial: false })),
      ...partialChannels,
    ].sort((a, b) => b.addedAt - a.addedAt);

    return {
      channels: allChannels,
      videos: videos
        .sort((a, b) => b.addedAt - a.addedAt)
        .map(({ userId: _userId, ...rest }) => rest),
      approvedChannelIds: Array.from(fullChannelIds),
      blocked: false,
      blockedReason: null,
      timeStatus,
    };
  },
});
