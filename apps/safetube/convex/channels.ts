import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { requireKidsOwnedBy, requireOwner, requireProfileOwner } from "./identity";
import { reconcileKidContent } from "./playability";

// Get all approved channels for a kid (parent dashboard: ContentLibrary,
// YouTubeSearch). Parent-only: the kid side reads videos.getPlayableContent.
export const getApprovedChannels = query({
  args: { kidProfileId: v.id("kidProfiles"), userToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireProfileOwner(ctx, args.userToken, args.kidProfileId, "channels.getApprovedChannels");
    const channels = await ctx.db
      .query("approvedChannels")
      .withIndex("by_kid", (q) => q.eq("kidProfileId", args.kidProfileId))
      .collect();

    return channels.sort((a, b) => b.addedAt - a.addedAt);
  },
});

// Check if a channel is approved for a kid
// Internal-only: no client callers.
export const isChannelApproved = internalQuery({
  args: {
    kidProfileId: v.id("kidProfiles"),
    channelId: v.string(),
  },
  handler: async (ctx, args) => {
    const channel = await ctx.db
      .query("approvedChannels")
      .withIndex("by_channel", (q) =>
        q.eq("kidProfileId", args.kidProfileId).eq("channelId", args.channelId)
      )
      .first();

    return !!channel;
  },
});

// Add a channel to the approved list
export const addApprovedChannel = mutation({
  args: {
    userId: v.id("users"),
    kidProfileId: v.id("kidProfiles"),
    channelId: v.string(),
    channelTitle: v.string(),
    thumbnailUrl: v.string(),
    description: v.optional(v.string()),
    subscriberCount: v.optional(v.string()),
    videoCount: v.optional(v.string()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "channels.addApprovedChannel");
    await requireKidsOwnedBy(ctx, args.userId, [args.kidProfileId]);
    // Check if already approved
    const existing = await ctx.db
      .query("approvedChannels")
      .withIndex("by_channel", (q) =>
        q.eq("kidProfileId", args.kidProfileId).eq("channelId", args.channelId)
      )
      .first();

    if (existing) {
      // Update existing
      await ctx.db.patch(existing._id, {
        channelTitle: args.channelTitle,
        thumbnailUrl: args.thumbnailUrl,
        description: args.description,
        subscriberCount: args.subscriberCount,
        videoCount: args.videoCount,
      });
      return existing._id;
    }

    // Create new
    const channelDocId = await ctx.db.insert("approvedChannels", {
      userId: args.userId,
      kidProfileId: args.kidProfileId,
      channelId: args.channelId,
      channelTitle: args.channelTitle,
      thumbnailUrl: args.thumbnailUrl,
      description: args.description,
      subscriberCount: args.subscriberCount,
      videoCount: args.videoCount,
      addedAt: Date.now(),
    });

    return channelDocId;
  },
});

// Add a channel to multiple kid profiles at once
// Internal-only: no client callers (still owner-checked for defence in depth).
export const addChannelToMultipleKids = internalMutation({
  args: {
    userId: v.id("users"),
    kidProfileIds: v.array(v.id("kidProfiles")),
    channelId: v.string(),
    channelTitle: v.string(),
    thumbnailUrl: v.string(),
    description: v.optional(v.string()),
    subscriberCount: v.optional(v.string()),
    videoCount: v.optional(v.string()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId, "channels.addChannelToMultipleKids");
    await requireKidsOwnedBy(ctx, args.userId, args.kidProfileIds);
    const results = [];

    for (const kidProfileId of args.kidProfileIds) {
      // Check if already approved
      const existing = await ctx.db
        .query("approvedChannels")
        .withIndex("by_channel", (q) =>
          q.eq("kidProfileId", kidProfileId).eq("channelId", args.channelId)
        )
        .first();

      if (existing) {
        results.push(existing._id);
        continue;
      }

      // Create new
      const channelDocId = await ctx.db.insert("approvedChannels", {
        userId: args.userId,
        kidProfileId,
        channelId: args.channelId,
        channelTitle: args.channelTitle,
        thumbnailUrl: args.thumbnailUrl,
        description: args.description,
        subscriberCount: args.subscriberCount,
        videoCount: args.videoCount,
        addedAt: Date.now(),
      });

      results.push(channelDocId);
    }

    return results;
  },
});

// Remove a channel from approved list. Also drops that channel's videos from
// the kid's playlists and marks matching approved requests "revoked" — except
// videos the parent approved individually, which stay playable.
export const removeApprovedChannel = mutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
    channelId: v.string(),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireProfileOwner(ctx, args.userToken, args.kidProfileId, "channels.removeApprovedChannel");
    const channel = await ctx.db
      .query("approvedChannels")
      .withIndex("by_channel", (q) =>
        q.eq("kidProfileId", args.kidProfileId).eq("channelId", args.channelId)
      )
      .first();

    if (channel) {
      await ctx.db.delete(channel._id);
    }

    await reconcileKidContent(ctx, args.kidProfileId);
  },
});
