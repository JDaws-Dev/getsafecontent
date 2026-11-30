import { v } from "convex/values";
import { query, mutation, internalQuery } from "./_generated/server";
import type { Id, Doc } from "./_generated/dataModel";
import { isOverDailyAllowance } from "./timeControls";
import { requireOwner, kidOrParent } from "./identity";

/**
 * Who may touch a playlist. With a parent token: the verified parent must own
 * it. Without one it's the kid screen, which has no parent session — accepted
 * by design — but the kid must name their own profile and it must be the
 * playlist's owner, so a stray playlist id alone can't edit someone else's.
 */
async function playlistAccess(
  ctx: { db: any },
  userToken: string | undefined,
  playlistId: Id<"playlists">,
  kidProfileId: Id<"kidProfiles"> | undefined,
): Promise<{ playlist: Doc<"playlists">; isParent: boolean }> {
  const playlist = (await ctx.db.get(playlistId)) as Doc<"playlists"> | null;
  if (!playlist) throw new Error("Playlist not found");
  if (userToken) {
    await requireOwner(ctx, userToken, playlist.userId);
    return { playlist, isParent: true };
  }
  if (!kidProfileId || playlist.kidProfileId !== kidProfileId) {
    throw new Error("Playlist not found");
  }
  return { playlist, isParent: false };
}

/**
 * Song ids a kid may put in their own playlist without a parent: songs
 * approved for THEM, plus whatever the parent put in their Discover (featured
 * songs, tracks of featured albums, tracks of featured playlists). Playlist
 * songs are playable, so before this a kid could add any Apple Music song.
 */
async function kidAllowedSongIds(ctx: { db: any }, kid: Doc<"kidProfiles">): Promise<Set<string>> {
  const visible = (forKids?: string[]) =>
    !forKids || forKids.length === 0 || forKids.includes(kid._id);
  const allowed = new Set<string>();
  const kidSongs = await ctx.db
    .query("approvedSongs")
    .withIndex("by_kid_profile", (q: any) => q.eq("kidProfileId", kid._id))
    .collect();
  for (const s of kidSongs) allowed.add(s.appleSongId);
  const featuredSongs = await ctx.db
    .query("approvedSongs")
    .withIndex("by_user_featured", (q: any) => q.eq("userId", kid.userId).eq("featured", true))
    .collect();
  for (const s of featuredSongs) {
    if (visible(s.featuredForKids)) allowed.add(s.appleSongId);
  }
  const albums = await ctx.db
    .query("approvedAlbums")
    .withIndex("by_user_featured", (q: any) => q.eq("userId", kid.userId).eq("featured", true))
    .collect();
  const seenAlbums = new Set<string>();
  for (const a of albums) {
    if (!a.appleAlbumId || seenAlbums.has(a.appleAlbumId) || !visible(a.featuredForKids)) continue;
    seenAlbums.add(a.appleAlbumId);
    const tracks = await ctx.db
      .query("albumTracks")
      .withIndex("by_user_and_album", (q: any) => q.eq("userId", kid.userId).eq("appleAlbumId", a.appleAlbumId))
      .collect();
    for (const t of tracks) allowed.add(t.appleSongId);
  }
  const featuredPlaylists = await ctx.db
    .query("featuredPlaylists")
    .withIndex("by_user", (q: any) => q.eq("userId", kid.userId))
    .collect();
  for (const fp of featuredPlaylists) {
    if (!visible(fp.featuredForKids)) continue;
    const tracks = await ctx.db
      .query("featuredPlaylistTracks")
      .withIndex("by_playlist", (q: any) => q.eq("playlistId", fp._id))
      .collect();
    for (const t of tracks) allowed.add(t.appleSongId);
  }
  return allowed;
}

// Get all playlists for a user
export const getPlaylists = query({
  args: { userId: v.id("users"), userToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireOwner(ctx, args.userToken, args.userId);
    return await ctx.db
      .query("playlists")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .collect();
  },
});

// Get all playlists for a kid
export const getPlaylistsForKid = query({
  // userToken is the PARENT's — the admin-side playlist exporter reads a kid's
  // playlists through here and must not go blank when the kid is over cap.
  args: { kidProfileId: v.id("kidProfiles"), userToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    // Time-limit gate — playlist docs carry their songs inline, so this is a
    // playable-content surface like the library. See songs.getApprovedSongsForKid.
    if (await isOverDailyAllowance(ctx, args.kidProfileId, args.userToken)) {
      return [];
    }
    return await ctx.db
      .query("playlists")
      .withIndex("by_kid_profile", (q) => q.eq("kidProfileId", args.kidProfileId))
      .collect();
  },
});

// Get a specific playlist
export const getPlaylist = internalQuery({
  args: { playlistId: v.id("playlists") },
  handler: async (ctx, args) => {
    const playlist = await ctx.db.get(args.playlistId);
    if (!playlist) return null;
    // Gated by id too, so holding a playlist id from before the cap was hit
    // isn't a way back to the songs inside it.
    if (await isOverDailyAllowance(ctx, playlist.kidProfileId)) {
      return null;
    }
    return playlist;
  },
});

// Create a new playlist
export const createPlaylist = mutation({
  args: {
    kidProfileId: v.id("kidProfiles"),
    userId: v.id("users"),
    name: v.string(),
    description: v.optional(v.string()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Kid or parent; the family always comes from the kid profile.
    const kid = await kidOrParent(ctx, args.userToken, args.kidProfileId);
    if (kid.userId !== args.userId) throw new Error("You don't have access to that.");
    const now = Date.now();
    return await ctx.db.insert("playlists", {
      kidProfileId: args.kidProfileId,
      userId: kid.userId,
      name: args.name,
      description: args.description,
      songs: [],
      createdAt: now,
      updatedAt: now,
    });
  },
});

// Update playlist name/description
export const updatePlaylist = mutation({
  args: {
    playlistId: v.id("playlists"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Parent-only (the Music tab's rename).
    const playlist = await ctx.db.get(args.playlistId);
    if (!playlist) throw new Error("Playlist not found");
    await requireOwner(ctx, args.userToken, playlist.userId);
    const { playlistId, name, description } = args;
    const definedUpdates = Object.fromEntries(
      Object.entries({ name, description }).filter(([_, value]) => value !== undefined)
    );

    await ctx.db.patch(playlistId, {
      ...definedUpdates,
      updatedAt: Date.now(),
    });
  },
});

// Delete a playlist
export const deletePlaylist = mutation({
  args: {
    playlistId: v.id("playlists"),
    kidProfileId: v.optional(v.id("kidProfiles")),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await playlistAccess(ctx, args.userToken, args.playlistId, args.kidProfileId);
    await ctx.db.delete(args.playlistId);
  },
});

// Add a song to a playlist
export const addSongToPlaylist = mutation({
  args: {
    playlistId: v.id("playlists"),
    song: v.object({
      appleSongId: v.string(),
      songName: v.string(),
      artistName: v.string(),
      albumName: v.optional(v.string()),
      artworkUrl: v.optional(v.string()),
      durationInMillis: v.optional(v.number()),
      appleAlbumId: v.optional(v.string()),
    }),
    kidProfileId: v.optional(v.id("kidProfiles")),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { playlist, isParent } = await playlistAccess(ctx, args.userToken, args.playlistId, args.kidProfileId);
    if (!isParent) {
      const kid = await ctx.db.get(playlist.kidProfileId);
      if (!kid || !(await kidAllowedSongIds(ctx, kid)).has(args.song.appleSongId)) {
        throw new Error("That song isn't approved yet.");
      }
    }

    // Check if song already exists in playlist
    const songExists = playlist.songs.some(
      (s) => s.appleSongId === args.song.appleSongId
    );

    if (!songExists) {
      await ctx.db.patch(args.playlistId, {
        songs: [...playlist.songs, args.song],
        updatedAt: Date.now(),
      });
    }
  },
});

// Add multiple songs to a playlist (for adding entire album)
export const addSongsToPlaylist = mutation({
  args: {
    playlistId: v.id("playlists"),
    songs: v.array(v.object({
      appleSongId: v.string(),
      songName: v.string(),
      artistName: v.string(),
      albumName: v.optional(v.string()),
      artworkUrl: v.optional(v.string()),
      durationInMillis: v.optional(v.number()),
      appleAlbumId: v.optional(v.string()),
    })),
    approveForKid: v.optional(v.boolean()), // If true, also approve songs for this kid's library (PARENT only)
    kidProfileId: v.optional(v.id("kidProfiles")),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const access = await playlistAccess(ctx, args.userToken, args.playlistId, args.kidProfileId);
    // Approving music is a parent decision — the kid screen can't ask for it.
    if (args.approveForKid && !access.isParent) throw new Error("Please sign in again.");
    let incoming = args.songs;
    if (!access.isParent) {
      const kid = await ctx.db.get(access.playlist.kidProfileId);
      const allowed = kid ? await kidAllowedSongIds(ctx, kid) : new Set<string>();
      incoming = incoming.filter((s) => allowed.has(s.appleSongId));
    }
    console.log('addSongsToPlaylist called with:', {
      playlistId: args.playlistId,
      songsCount: args.songs.length,
      approveForKid: args.approveForKid,
    });

    const playlist = access.playlist;

    console.log('Current playlist has', playlist.songs.length, 'songs');

    // Filter out songs that already exist in playlist
    const existingSongIds = new Set(playlist.songs.map(s => s.appleSongId));
    const newSongs = incoming.filter(s => !existingSongIds.has(s.appleSongId));

    console.log('Filtered to', newSongs.length, 'new songs to add');

    if (newSongs.length > 0) {
      await ctx.db.patch(args.playlistId, {
        songs: [...playlist.songs, ...newSongs],
        updatedAt: Date.now(),
      });

      console.log('Successfully added songs, new total:', playlist.songs.length + newSongs.length);

      // If approveForKid is true, also approve these songs for the kid's library
      if (args.approveForKid) {
        for (const song of newSongs) {
          // Check if song is already approved. by_user_and_song narrows to
          // this family's copies of this one song (≈ #kids rows) — the
          // previous unindexed filter scanned the whole approvedSongs table
          // per song in this loop (32k-read cliff, same shape as the May 4
          // kidRequests incident).
          const existing = await ctx.db
            .query("approvedSongs")
            .withIndex("by_user_and_song", (q) =>
              q.eq("userId", playlist.userId).eq("appleSongId", song.appleSongId)
            )
            .filter((q) => q.eq(q.field("kidProfileId"), playlist.kidProfileId))
            .first();

          if (!existing) {
            await ctx.db.insert("approvedSongs", {
              userId: playlist.userId,
              kidProfileId: playlist.kidProfileId,
              appleSongId: song.appleSongId,
              songName: song.songName,
              artistName: song.artistName,
              albumName: song.albumName,
              artworkUrl: song.artworkUrl,
              durationInMillis: song.durationInMillis,
              approvedAt: Date.now(),
            });
          }
        }
      }
    }

    return newSongs.length; // Return number of songs added
  },
});

// Remove a song from a playlist
export const removeSongFromPlaylist = mutation({
  args: {
    playlistId: v.id("playlists"),
    appleSongId: v.string(),
    kidProfileId: v.optional(v.id("kidProfiles")),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { playlist } = await playlistAccess(ctx, args.userToken, args.playlistId, args.kidProfileId);

    const updatedSongs = playlist.songs.filter(
      (s) => s.appleSongId !== args.appleSongId
    );

    await ctx.db.patch(args.playlistId, {
      songs: updatedSongs,
      updatedAt: Date.now(),
    });
  },
});

// Reorder songs in a playlist. Takes only the new order of song ids and
// rearranges the songs already there, so it can't add, drop or alter a song
// (the old version replaced the whole list, which could slip in unapproved
// music). Ids it doesn't mention keep their place at the end.
export const reorderPlaylistSongs = mutation({
  args: {
    playlistId: v.id("playlists"),
    kidProfileId: v.id("kidProfiles"),
    order: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const playlist = await ctx.db.get(args.playlistId);
    if (!playlist || playlist.kidProfileId !== args.kidProfileId) {
      throw new Error("Playlist not found");
    }
    const byId = new Map(playlist.songs.map((s) => [s.appleSongId, s]));
    const seen = new Set<string>();
    const reordered = [];
    for (const id of args.order) {
      const song = byId.get(id);
      if (song && !seen.has(id)) {
        reordered.push(song);
        seen.add(id);
      }
    }
    for (const song of playlist.songs) {
      if (!seen.has(song.appleSongId)) reordered.push(song);
    }
    await ctx.db.patch(args.playlistId, { songs: reordered, updatedAt: Date.now() });
  },
});
