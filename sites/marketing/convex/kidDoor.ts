import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { Scrypt } from "lucia";

/**
 * Kid-door lock (Dec 2026 kid-escape audit).
 *
 * A kid's device belongs to the first family code used on it (the door keeps
 * that code on the device). Moving it to a different family needs the
 * password of a parent in the family that owns the device, and that parent
 * gets an email whenever someone tries. This stops a kid from making their
 * own parent account and pointing the door at it.
 */

const scrypt = new Scrypt();
const TRY_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRIES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TRIES_PER_DAY = 20;
const ALERT_GAP_MS = 6 * 60 * 60 * 1000;

const clean = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);

export const _recordTry = internalMutation({
  args: { familyCode: v.string() },
  handler: async (ctx, { familyCode }) => {
    const now = Date.now();
    const recent = await ctx.db
      .query("kidDoorUnlockTries")
      .withIndex("by_family_and_at", (q) => q.eq("familyCode", familyCode).gt("at", now - TRY_WINDOW_MS))
      .collect();
    if (recent.length >= MAX_TRIES) return { allowed: false };
    const today = await ctx.db
      .query("kidDoorUnlockTries")
      .withIndex("by_family_and_at", (q) => q.eq("familyCode", familyCode).gt("at", now - DAY_MS))
      .take(MAX_TRIES_PER_DAY);
    if (today.length >= MAX_TRIES_PER_DAY) return { allowed: false };
    await ctx.db.insert("kidDoorUnlockTries", { familyCode, at: now });
    return { allowed: true };
  },
});

export const _passwordHashFor = internalQuery({
  args: { familyCode: v.string() },
  handler: async (ctx, { familyCode }) => {
    const parent = await ctx.db.query("users").withIndex("by_familyCode", (q) => q.eq("familyCode", familyCode)).first();
    if (!parent?.email) return { found: false, hash: null };
    const acct = await ctx.db
      .query("authAccounts")
      .withIndex("providerAndAccountId", (q) => q.eq("provider", "password").eq("providerAccountId", parent.email!))
      .first();
    return { found: true, hash: acct?.secret ?? null };
  },
});

/** A parent of the family that owns this device enters their password. */
export const unlock = action({
  args: { fromCode: v.string(), password: v.string(), toCode: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ ok: boolean; error?: string }> => {
    const fromCode = clean(args.fromCode);
    if (fromCode.length !== 6 || !args.password) return { ok: false, error: "Enter the password." };
    const gate: { allowed: boolean } = await ctx.runMutation(internal.kidDoor._recordTry, { familyCode: fromCode });
    if (!gate.allowed) return { ok: false, error: "Too many tries. Wait 15 minutes and try again." };
    const who: { found: boolean; hash: string | null } = await ctx.runQuery(internal.kidDoor._passwordHashFor, { familyCode: fromCode });
    // A family that no longer exists can't hold the device.
    if (!who.found) return { ok: true };
    if (!who.hash) {
      return { ok: false, error: "This parent signs in with Google. Use \"Forgot password\" on the sign-in page to set a password, then try again." };
    }
    let good = false;
    try { good = await scrypt.verify(who.hash, args.password); } catch { good = false; }
    if (!good) {
      // A wrong password is worth telling the owner about (rate-limited).
      await ctx.runMutation(internal.kidDoor._alertOwner, { familyCode: fromCode, toCode: clean(args.toCode ?? "") || "unknown" });
      return { ok: false, error: "That password isn't right." };
    }
    return { ok: true };
  },
});

/** Someone tried to move this device to another family: tell the owner. */
export const reportSwitchAttempt = mutation({
  args: { fromCode: v.string(), toCode: v.string() },
  handler: async (ctx, args) => {
    const fromCode = clean(args.fromCode);
    const toCode = clean(args.toCode);
    if (fromCode.length !== 6 || toCode.length !== 6 || fromCode === toCode) return;
    await alertOwner(ctx, fromCode, toCode);
  },
});

export const _alertOwner = internalMutation({
  args: { familyCode: v.string(), toCode: v.string() },
  handler: async (ctx, { familyCode, toCode }) => { await alertOwner(ctx, familyCode, toCode); },
});

async function alertOwner(ctx: MutationCtx, fromCode: string, toCode: string) {
  const parent = await ctx.db.query("users").withIndex("by_familyCode", (q) => q.eq("familyCode", fromCode)).first();
  if (!parent?.email) return;
  const now = Date.now();
  const recent = await ctx.db
    .query("kidDoorAlerts")
    .withIndex("by_family_and_at", (q) => q.eq("familyCode", fromCode).gt("at", now - ALERT_GAP_MS))
    .first();
  if (recent) return;
  await ctx.db.insert("kidDoorAlerts", { familyCode: fromCode, at: now });
  await ctx.scheduler.runAfter(0, internal.kidDoor._sendAlertEmail, { email: parent.email, toCode });
}

export const _sendAlertEmail = internalAction({
  args: { email: v.string(), toCode: v.string() },
  handler: async (_ctx, { email, toCode }) => {
    const apiKey = process.env.RESEND_API_KEY || process.env.RESEND_KEY;
    if (!apiKey) return;
    const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;line-height:1.6;color:#221D2E;max-width:560px;margin:0 auto;padding:24px;background:#FBF6EF">
  <h1 style="font-size:22px;margin:0 0 16px">Someone tried to switch your kid's device to another family</h1>
  <p style="margin:0 0 16px">On one of your kids' devices, someone just tried to open the Safe Family kid door with a family code that isn't yours${toCode === "unknown" ? "" : ` (${toCode})`}. Switching needs your Safe Family password, so nothing changed unless you entered it.</p>
  <p style="margin:0 0 16px">If this wasn't you, your child may have made a second account to get around your settings. It's worth a quick conversation, and a look at which sites their device allows.</p>
  <p style="margin:0 0 16px;font-size:14px;color:#6b6478">If this was you, you can ignore this email. We send at most one of these every 6 hours.</p>
</body></html>`;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Safe Family <notifications@getsafefamily.com>",
        reply_to: "jeremiah@getsafefamily.com",
        to: email,
        subject: "Someone tried to switch your kid's device to another family",
        html,
      }),
    });
    if (!res.ok) console.error(`[kidDoor] alert email HTTP ${res.status}`);
  },
});
