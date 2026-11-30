import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";

/**
 * Password Reset Token Management
 *
 * Internal mutations for managing OTP tokens for the central JWT auth password reset flow.
 * These are called by the /requestPasswordReset and /resetPassword HTTP endpoints.
 */

/**
 * Delete any existing password reset tokens for an email
 * Called before creating a new token to ensure only one valid token exists
 */
export const deleteExistingTokens = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const email = args.email.toLowerCase().trim();

    // Find all tokens for this email
    const tokens = await ctx.db
      .query("passwordResetTokens")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();

    // Delete them all
    for (const token of tokens) {
      await ctx.db.delete(token._id);
    }

    return { deleted: tokens.length };
  },
});

/**
 * Create a new password reset token
 */
export const createToken = internalMutation({
  args: {
    email: v.string(),
    token: v.string(),
    expiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();

    const tokenId = await ctx.db.insert("passwordResetTokens", {
      email: args.email.toLowerCase().trim(),
      token: args.token,
      expiresAt: args.expiresAt,
      used: false,
      createdAt: now,
    });

    return { tokenId };
  },
});

// A code dies after this many wrong guesses (1-in-1,000,000 per guess).
const MAX_CODE_ATTEMPTS = 5;
// Reset emails per address per hour, enforced in the database.
const MAX_RESET_REQUESTS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

/** Constant-time compare for equal-length codes, so timing doesn't leak digits. */
function sameCode(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Record a reset-email request and say whether it may go out.
 * Allows MAX_RESET_REQUESTS_PER_HOUR per email per rolling hour.
 */
export const noteResetRequest = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const email = args.email.toLowerCase().trim();
    const now = Date.now();
    const recent = await ctx.db
      .query("passwordResetRequests")
      .withIndex("by_email_time", (q) => q.eq("email", email).gte("requestedAt", now - HOUR_MS))
      .collect();
    if (recent.length >= MAX_RESET_REQUESTS_PER_HOUR) {
      return { allowed: false };
    }
    await ctx.db.insert("passwordResetRequests", { email, requestedAt: now });
    return { allowed: true };
  },
});

/**
 * Verify a password reset code and mark it as used.
 *
 * Looks up the email's live code (requestPasswordReset keeps only one) and
 * compares it here, so a wrong guess counts against that code. After
 * MAX_CODE_ATTEMPTS wrong guesses the code is dead and a new one must be
 * requested.
 *
 * Returns { valid: true } if the code is right, unused and not expired.
 * Returns { valid: false, error: "..." } otherwise.
 */
export const verifyAndConsumeToken = internalMutation({
  args: {
    email: v.string(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const email = args.email.toLowerCase().trim();
    const token = args.token.trim();
    const now = Date.now();

    // Newest live code for this email.
    const rows = await ctx.db
      .query("passwordResetTokens")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    const live = rows
      .filter((r) => !r.used && r.expiresAt >= now)
      .sort((a, b) => b.createdAt - a.createdAt)[0];

    if (!live) {
      return { valid: false, error: "This reset code is invalid or has expired. Request a new one." };
    }

    if (!sameCode(live.token, token)) {
      const failedAttempts = (live.failedAttempts ?? 0) + 1;
      if (failedAttempts >= MAX_CODE_ATTEMPTS) {
        await ctx.db.patch(live._id, { failedAttempts, used: true });
        return { valid: false, error: "Too many wrong codes. Request a new reset code." };
      }
      await ctx.db.patch(live._id, { failedAttempts });
      return { valid: false, error: "Invalid reset code" };
    }

    // Mark as used (don't delete - keep for audit trail)
    await ctx.db.patch(live._id, { used: true });

    return { valid: true };
  },
});

/**
 * Clean up expired tokens (can be called periodically)
 */
export const cleanupExpiredTokens = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();

    // Get all tokens
    const tokens = await ctx.db.query("passwordResetTokens").collect();

    let deleted = 0;
    for (const token of tokens) {
      // Delete if expired and used, or if very old (> 7 days)
      const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
      if ((token.expiresAt < now && token.used) || token.createdAt < sevenDaysAgo) {
        await ctx.db.delete(token._id);
        deleted++;
      }
    }

    // Per-email request log: only the last hour matters; keep a day.
    const oldRequests = await ctx.db
      .query("passwordResetRequests")
      .filter((q) => q.lt(q.field("requestedAt"), now - 24 * 60 * 60 * 1000))
      .collect();
    for (const r of oldRequests) {
      await ctx.db.delete(r._id);
      deleted++;
    }

    return { deleted };
  },
});
