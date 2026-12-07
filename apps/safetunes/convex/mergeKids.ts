import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import type { Id } from "./_generated/dataModel";

/**
 * Operator tool: fold a duplicate kid profile (`dropId`) into the one to keep
 * (`keepId`), then delete the duplicate. Used for families hit by the
 * double-onboarding bug (hub signup synced the kids, then SafeTunes' own setup
 * screen created them again). Same parent only.
 *
 * Everything that points at the duplicate moves to the kept profile. Where the
 * kept profile already has the same song/album/day, the duplicate's copy is
 * dropped instead of moved. The kept profile takes the duplicate's PIN only if
 * it has none of its own. dryRun=true reports what would happen and changes
 * nothing.
 */
export const mergeDuplicateKid = internalMutation({
  args: { keepId: v.id("kidProfiles"), dropId: v.id("kidProfiles"), dryRun: v.boolean() },
  handler: async (ctx, { keepId, dropId, dryRun }) => {
    if (keepId === dropId) throw new Error("keepId and dropId are the same");
    const keep = await ctx.db.get(keepId);
    const drop = await ctx.db.get(dropId);
    if (!keep || !drop) throw new Error("profile not found");
    if (keep.userId !== drop.userId) throw new Error("different parents");

    const report: Record<string, { moved: number; droppedAsDuplicate: number }> = {};
    const tally = (t: string, moved: boolean) => {
      report[t] ??= { moved: 0, droppedAsDuplicate: 0 };
      if (moved) report[t].moved++; else report[t].droppedAsDuplicate++;
    };

    // Move rows keyed by kidProfileId; `key` identifies "the same thing" so a
    // copy the kept profile already has is deleted rather than duplicated.
    const move = async (
      table: string,
      index: string,
      key: ((r: any) => string) | null,
    ) => {
      const q = (id: Id<"kidProfiles">) =>
        (ctx.db.query(table as any) as any).withIndex(index, (x: any) => x.eq("kidProfileId", id)).collect();
      const keepRows: any[] = key ? await q(keepId) : [];
      const have = new Set(keepRows.map((r) => key!(r)));
      for (const r of await q(dropId)) {
        if (key && have.has(key(r))) {
          tally(table, false);
          if (!dryRun) await ctx.db.delete(r._id);
        } else {
          tally(table, true);
          if (!dryRun) await ctx.db.patch(r._id, { kidProfileId: keepId } as any);
          if (key) have.add(key(r));
        }
      }
    };

    await move("approvedSongs", "by_kid_profile", (r) => r.appleSongId);
    await move("approvedAlbums", "by_kid_profile", (r) => r.appleAlbumId);
    await move("dailyListeningTime", "by_kid", (r) => r.date);
    await move("sharedScreenTimeCache", "by_kid_day", (r) => r.day);
    await move("recentlyPlayed", "by_kid_profile", (r) => r.appleSongId ?? r._id);
    await move("playlists", "by_kid_profile", null);
    await move("albumRequests", "by_kid_profile", null);
    await move("songRequests", "by_kid_profile", null);
    await move("blockedSearches", "by_kid_profile", null);
    await move("preApprovedContent", "by_kid_profile", null);
    await move("discoveryHistory", "by_kid", null);

    // "Featured for" lists on this family's rows: swap the duplicate's id.
    const fixFeatured = async (table: string, rows: any[]) => {
      for (const r of rows) {
        const f: string[] | undefined = r.featuredForKids;
        if (!f || !f.includes(dropId)) continue;
        const next = Array.from(new Set(f.map((id) => (id === dropId ? keepId : id))));
        report[`${table}.featuredForKids`] ??= { moved: 0, droppedAsDuplicate: 0 };
        report[`${table}.featuredForKids`].moved++;
        if (!dryRun) await ctx.db.patch(r._id, { featuredForKids: next } as any);
      }
    };
    const siblings = await ctx.db
      .query("kidProfiles")
      .withIndex("by_user", (q) => q.eq("userId", keep.userId))
      .collect();
    for (const s of siblings) {
      await fixFeatured("approvedSongs", await ctx.db.query("approvedSongs").withIndex("by_kid_profile", (q) => q.eq("kidProfileId", s._id)).collect());
      await fixFeatured("approvedAlbums", await ctx.db.query("approvedAlbums").withIndex("by_kid_profile", (q) => q.eq("kidProfileId", s._id)).collect());
    }
    await fixFeatured("featuredPlaylists", await ctx.db.query("featuredPlaylists").withIndex("by_user", (q) => q.eq("userId", keep.userId)).collect());

    const takePin = !keep.pin && Boolean(drop.pin);
    if (!dryRun) {
      if (takePin) await ctx.db.patch(keepId, { pin: drop.pin });
      await ctx.db.delete(dropId);
    }
    return { keep: keep.name, drop: drop.name, takePin, deletedDuplicate: !dryRun, report };
  },
});
