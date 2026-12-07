import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { getAuthUserId } from "./auth";

/**
 * Email confirmation for card-less trials (Dec 2026 kid-escape audit).
 *
 * A kid could sign up with a made-up address, approve any YouTube channel in
 * their own dashboard, and use that family code at the kid door. Now a new
 * trial is "pending" until the emailed link is clicked: the parent can set
 * things up meanwhile, but the family bundle carries kidDoorHold and every
 * app refuses kid sign-in while it is set.
 *
 * The link carries a random token; only its SHA-256 is stored.
 */

const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RESEND_GAP_MS = 60 * 1000;
const MAX_SENDS = 10;
const SITE = "https://getsafefamily.com";

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const _forSend = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    const u = await ctx.db.get(userId);
    if (!u || !u.emailConfirmPending || !u.email) return null;
    return { email: u.email, name: u.name ?? null, sends: u.emailConfirmSends ?? 0 };
  },
});

export const _storeToken = internalMutation({
  args: { userId: v.id("users"), tokenHash: v.string() },
  handler: async (ctx, { userId, tokenHash }) => {
    const u = await ctx.db.get(userId);
    if (!u || !u.emailConfirmPending) return;
    await ctx.db.patch(userId, {
      emailConfirmTokenHash: tokenHash,
      emailConfirmSentAt: Date.now(),
      emailConfirmSends: (u.emailConfirmSends ?? 0) + 1,
    });
  },
});

/** Make a fresh link and email it. Each send replaces the previous link. */
export const send = internalAction({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    const who = await ctx.runQuery(internal.emailConfirm._forSend, { userId });
    if (!who) return;
    if (who.sends >= MAX_SENDS) {
      console.warn("[emailConfirm] send cap reached");
      return;
    }
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
    await ctx.runMutation(internal.emailConfirm._storeToken, { userId, tokenHash: await sha256(token) });

    const apiKey = process.env.RESEND_API_KEY || process.env.RESEND_KEY;
    if (!apiKey) {
      console.error("[emailConfirm] no Resend key");
      return;
    }
    const link = `${SITE}/confirm-email?token=${token}`;
    const hi = who.name ? `Hi ${escapeHtml(who.name.split(" ")[0])},` : "Hi,";
    const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;line-height:1.6;color:#221D2E;max-width:560px;margin:0 auto;padding:24px;background:#FBF6EF">
  <h1 style="font-size:24px;margin:0 0 16px">Confirm your email</h1>
  <p style="margin:0 0 16px">${hi}</p>
  <p style="margin:0 0 16px">Welcome to Safe Family. Please confirm this is your email address. Until you do, your kids can't sign in to SafeTunes, SafeTube or SafeStudy. You can still set everything up in your dashboard.</p>
  <p style="margin:24px 0;text-align:center"><a href="${link}" style="display:inline-block;background:#221D2E;color:#fff;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:600">Confirm my email</a></p>
  <p style="margin:0 0 16px;font-size:14px;color:#6b6478">This link works for 7 days. If you didn't sign up for Safe Family, you can ignore this email.</p>
  <p style="margin:24px 0 0;font-size:14px;color:#6b6478">Questions? Reply to this email.</p>
</body></html>`;
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Safe Family <noreply@getsafefamily.com>",
        reply_to: "jeremiah@getsafefamily.com",
        to: who.email,
        subject: "Confirm your email for Safe Family",
        html,
      }),
    });
    if (!res.ok) console.error(`[emailConfirm] Resend HTTP ${res.status}`);
  },
});

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** The emailed link lands here. Anyone holding the token may confirm. */
export const confirm = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    if (!/^[0-9a-f]{64}$/.test(token)) return { ok: false as const, reason: "bad" };
    const hash = await sha256(token);
    const u = await ctx.db
      .query("users")
      .withIndex("by_email_confirm_token", (q) => q.eq("emailConfirmTokenHash", hash))
      .first();
    if (!u) return { ok: false as const, reason: "used" };
    if (!u.emailConfirmSentAt || Date.now() - u.emailConfirmSentAt > LINK_TTL_MS) {
      return { ok: false as const, reason: "expired" };
    }
    const now = Date.now();
    await ctx.db.patch(u._id, {
      emailConfirmPending: undefined,
      emailConfirmTokenHash: undefined,
      emailConfirmedAt: now,
      emailVerificationTime: now,
    });
    return { ok: true as const };
  },
});

/** For the dashboard banner. */
export const status = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const u = await ctx.db.get(userId);
    if (!u) return null;
    return { pending: Boolean(u.emailConfirmPending), email: u.email ?? null };
  },
});

export const resend = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Please sign in again.");
    const u = await ctx.db.get(userId);
    if (!u?.emailConfirmPending) return { ok: true as const, already: true };
    if (u.emailConfirmSentAt && Date.now() - u.emailConfirmSentAt < RESEND_GAP_MS) {
      return { ok: false as const, error: "We just sent one. Give it a minute, and check your spam folder." };
    }
    if ((u.emailConfirmSends ?? 0) >= MAX_SENDS) {
      return { ok: false as const, error: "We've sent several already. Email jeremiah@getsafefamily.com and we'll sort it out." };
    }
    await ctx.scheduler.runAfter(0, internal.emailConfirm.send, { userId });
    return { ok: true as const };
  },
});

/** Support: confirm a family by hand (e.g. they mistyped their email). */
export const adminClear = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, { email }) => {
    const u = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", email.toLowerCase().trim())).first();
    if (!u) return { ok: false };
    const now = Date.now();
    await ctx.db.patch(u._id, { emailConfirmPending: undefined, emailConfirmTokenHash: undefined, emailConfirmedAt: now });
    return { ok: true };
  },
});
