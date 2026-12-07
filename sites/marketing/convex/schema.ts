import { defineSchema, defineTable } from "convex/server";
import { authTables } from "@convex-dev/auth/server";
import { v } from "convex/values";

/**
 * Central Accounts Schema for Safe Family
 *
 * This is the unified authentication and subscription system for all Safe Family apps.
 * Users sign up once here, then their subscription status is synced to individual apps.
 *
 * Flow:
 * 1. User signs up on getsafefamily.com (creates account here)
 * 2. Stripe checkout creates subscription
 * 3. Webhook updates account status and entitledApps
 * 4. User accesses individual apps, which verify entitlement via API
 */

export default defineSchema({
  // Spread Convex Auth tables (authAccounts, authRefreshTokens, authSessions, authVerificationCodes, authVerifiers, etc.)
  ...authTables,

  // Central accounts table - single source of truth for all Safe Family users
  users: defineTable({
    // Convex Auth required fields
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    email: v.optional(v.string()),
    emailVerificationTime: v.optional(v.float64()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.float64()),
    isAnonymous: v.optional(v.boolean()),

    // Subscription fields
    subscriptionStatus: v.optional(
      v.union(
        v.literal("trial"),
        v.literal("active"),
        v.literal("lifetime"),
        v.literal("canceled"),
        v.literal("past_due"),
        v.literal("incomplete"),
        v.literal("expired")
      )
    ),
    trialStartedAt: v.optional(v.number()), // Unix timestamp when trial started
    trialExpiresAt: v.optional(v.number()), // Unix timestamp when trial expires
    stripeCustomerId: v.optional(v.string()), // Stripe customer ID
    stripeSubscriptionId: v.optional(v.string()), // Stripe subscription ID
    subscriptionEndsAt: v.optional(v.number()), // When current period ends
    billingInterval: v.optional(v.union(v.literal("monthly"), v.literal("yearly"))),

    // Entitlements - which apps the user has access to
    // For bundle subscribers, all apps are included
    // For individual app subscribers, only their purchased apps
    entitledApps: v.optional(
      v.array(
        v.union(
          v.literal("safetunes"),
          v.literal("safetube"),
          v.literal("safereads"),
          v.literal("safestudy"),
          v.literal("safespark")
        )
      )
    ),

    // Onboarding tracking per app - so we know if they've set up each app
    onboardingCompleted: v.optional(
      v.object({
        safetunes: v.optional(v.boolean()),
        safetube: v.optional(v.boolean()),
        safereads: v.optional(v.boolean()),
        safestudy: v.optional(v.boolean()),
        safespark: v.optional(v.boolean()),
      })
    ),

    // Promo code tracking
    couponCode: v.optional(v.string()), // Coupon code used at signup (e.g., "DAWSFRIEND")
    couponRedeemedAt: v.optional(v.number()), // When coupon was redeemed

    // Account metadata
    createdAt: v.optional(v.number()), // When account was created
    lastLoginAt: v.optional(v.number()), // Last login timestamp
    timezone: v.optional(v.string()), // IANA timezone for notifications

    // Grandfather clause fields - for users migrated from individual apps
    // These users keep their original rate and get access to ALL apps
    grandfathered: v.optional(v.boolean()), // true if migrated from legacy single-app subscription
    grandfatheredRate: v.optional(v.number()), // Their locked-in monthly rate (e.g., 4.99)
    grandfatheredFrom: v.optional(
      v.union(
        v.literal("safetunes"),
        v.literal("safetube"),
        v.literal("safereads"),
        v.literal("safestudy"),
        v.literal("safespark")
      )
    ), // Which app they originally subscribed to
    migratedAt: v.optional(v.number()), // When they were migrated to central accounts

    // Provisioning tracking - when user was provisioned to each app
    provisionedAt: v.optional(
      v.object({
        safetunes: v.optional(v.number()),
        safetube: v.optional(v.number()),
        safereads: v.optional(v.number()),
        safestudy: v.optional(v.number()),
        safespark: v.optional(v.number()),
      })
    ),

    // Unified family code shared across all 4 apps. Source of truth for
    // kid-login codes. Apps sync to this value during provisioning.
    familyCode: v.optional(v.string()),

    // Email confirmation for card-less trials (Dec 2026). While pending, the
    // parent can use the dashboard but kids can't sign in to any app: a kid
    // could otherwise make a throwaway parent account and approve anything.
    emailConfirmPending: v.optional(v.boolean()),
    emailConfirmTokenHash: v.optional(v.string()),
    emailConfirmSentAt: v.optional(v.number()),
    emailConfirmSends: v.optional(v.number()),
    emailConfirmedAt: v.optional(v.number()),
  })
    .index("email", ["email"]) // Required by Convex Auth
    .index("by_email_confirm_token", ["emailConfirmTokenHash"])
    .index("phone", ["phone"]) // Required by Convex Auth
    .index("by_stripe_customer_id", ["stripeCustomerId"])
    .index("by_stripe_subscription_id", ["stripeSubscriptionId"])
    .index("by_subscription_status", ["subscriptionStatus"])
    .index("by_familyCode", ["familyCode"]),

  // Unified kid profiles — foundation for syncing kid metadata across all 4 apps.
  // Apps currently each store their own kid records; this table becomes the source
  // of truth. Each app's provisioning flow will eventually read from here and mirror
  // locally (matching the auth + familyCode pattern).
  kids: defineTable({
    parentUserId: v.id("users"),
    name: v.string(),
    age: v.optional(v.number()),
    color: v.optional(v.string()), // Avatar color (red/blue/green/purple/orange/pink/teal/yellow/etc.)
    avatarIcon: v.optional(v.string()), // Emoji or icon key to render
    // Optional 4-digit PIN (hashed) for profile pick flow
    pinHash: v.optional(v.string()),
    // Soft-deleted flag so deletions propagate across apps without data loss
    archived: v.optional(v.boolean()),
    // ── Universal settings (set once on the hub, applied by every app) ──
    paused: v.optional(v.boolean()),          // "Pause everything" for this child
    requestsEnabled: v.optional(v.boolean()), // may the child send approval requests
    allowedStartTime: v.optional(v.string()), // "08:00" — allowed hours, family timezone
    allowedEndTime: v.optional(v.string()),   // "21:00"
    // Profile photo the parent uploaded (hub file storage). Synced to every
    // app as a URL; apps show it in place of the colored initial.
    photoStorageId: v.optional(v.id("_storage")),
    createdAt: v.number(),
    updatedAt: v.optional(v.number()),
  })
    .index("by_parent", ["parentUserId"])
    .index("by_parent_and_archived", ["parentUserId", "archived"]),

  // Coupon codes for lifetime access or extended trials
  couponCodes: defineTable({
    code: v.string(), // The coupon code (e.g., "DAWSFRIEND", "DEWITT")
    type: v.union(v.literal("lifetime"), v.literal("trial_extension")),
    grantedApps: v.optional(
      v.array(
        v.union(
          v.literal("safetunes"),
          v.literal("safetube"),
          v.literal("safereads"),
          v.literal("safestudy"),
          v.literal("safespark")
        )
      )
    ), // Which apps this code grants access to (null = all apps)
    trialDays: v.optional(v.number()), // For trial_extension type, how many days to add
    usageLimit: v.optional(v.number()), // null = unlimited
    usageCount: v.number(),
    active: v.boolean(),
    description: v.optional(v.string()),
    createdAt: v.number(),
    expiresAt: v.optional(v.number()), // When code expires (null = never)
  }).index("by_code", ["code"]),

  // Subscription events - audit trail for debugging and analytics
  subscriptionEvents: defineTable({
    userId: v.optional(v.id("users")), // User affected (null if user not found yet)
    email: v.string(), // Email for tracking (in case user not yet created)
    eventType: v.string(), // Event types listed below
    /**
     * Event types:
     * - "checkout.started" - User started checkout
     * - "checkout.completed" - Stripe checkout session completed
     * - "subscription.created" - Subscription was created
     * - "subscription.updated" - Subscription was updated (status change, plan change)
     * - "subscription.canceled" - User canceled subscription
     * - "subscription.expired" - Subscription period ended without renewal
     * - "payment.succeeded" - Payment was successful
     * - "payment.failed" - Payment failed
     * - "trial.started" - Trial started
     * - "trial.expired" - Trial expired without conversion
     * - "coupon.applied" - Coupon code was applied
     * - "entitlement.granted" - App access was granted
     * - "entitlement.revoked" - App access was revoked
     * - "webhook.received" - Generic webhook received (for debugging)
     * - "webhook.error" - Webhook processing failed
     * - "api.access_denied" - User tried to access app without entitlement
     */
    eventData: v.optional(v.string()), // JSON stringified event data
    subscriptionStatus: v.optional(v.string()), // Status after this event
    stripeSubscriptionId: v.optional(v.string()),
    stripeCustomerId: v.optional(v.string()),
    stripeEventId: v.optional(v.string()), // Stripe event ID for deduplication
    errorMessage: v.optional(v.string()), // Error message if event failed
    ipAddress: v.optional(v.string()), // For security audit
    userAgent: v.optional(v.string()), // Browser/device info
    timestamp: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_email", ["email"])
    .index("by_type", ["eventType"])
    .index("by_timestamp", ["timestamp"])
    .index("by_email_and_timestamp", ["email", "timestamp"])
    .index("by_stripe_event_id", ["stripeEventId"]),

  // Password reset tokens for central JWT auth
  // OTP codes sent via email for password reset
  passwordResetTokens: defineTable({
    email: v.string(), // Email address requesting reset
    token: v.string(), // 6-digit OTP code
    expiresAt: v.number(), // Unix timestamp when token expires
    used: v.boolean(), // Whether token has been used
    createdAt: v.number(),
    // Wrong guesses against this code. At MAX_CODE_ATTEMPTS the code is dead
    // (marked used). Optional: older rows have no counter.
    failedAttempts: v.optional(v.number()),
  })
    .index("by_email", ["email"])
    .index("by_token", ["token"])
    .index("by_email_and_token", ["email", "token"]),

  // One row per password-reset email request, for a per-email cap that holds
  // across isolates (the in-memory per-IP limit in authEndpoints.ts doesn't).
  // Rows older than a day are deleted by passwordReset.cleanupExpiredTokens.
  // One row per kid-photo upload URL handed out, for the hourly cap.
  // Kid-door lock: password tries to move a kid's device to another family,
  // and the alert emails sent to the family that owns the device.
  kidDoorUnlockTries: defineTable({
    familyCode: v.string(),
    at: v.number(),
  }).index("by_family_and_at", ["familyCode", "at"]),
  kidDoorAlerts: defineTable({
    familyCode: v.string(),
    at: v.number(),
  }).index("by_family_and_at", ["familyCode", "at"]),

  photoUploads: defineTable({
    parentUserId: v.id("users"),
    at: v.number(),
  }).index("by_parent_and_at", ["parentUserId", "at"]),

  passwordResetRequests: defineTable({
    email: v.string(),
    requestedAt: v.number(),
  }).index("by_email_time", ["email", "requestedAt"]),

  // App-specific data sync tracking - tracks when each app was last synced
  appSyncStatus: defineTable({
    userId: v.id("users"),
    app: v.union(
      v.literal("safetunes"),
      v.literal("safetube"),
      v.literal("safereads"),
      v.literal("safestudy"),
      v.literal("safespark")
    ),
    lastSyncedAt: v.number(), // When we last synced to this app
    syncStatus: v.union(
      v.literal("synced"),
      v.literal("pending"),
      v.literal("failed")
    ),
    lastError: v.optional(v.string()), // Error message if sync failed
    appUserId: v.optional(v.string()), // User ID in the app's database (for reference)
  })
    .index("by_user", ["userId"])
    .index("by_user_and_app", ["userId", "app"])
    .index("by_sync_status", ["syncStatus"]),

  // Trial summary reports — each app POSTs its daily trial check results here.
  // Marketing Central aggregates and sends one combined admin email.
  trialSummaryReports: defineTable({
    app: v.union(
      v.literal("safetunes"),
      v.literal("safetube"),
      v.literal("safereads"),
      v.literal("safestudy"),
      v.literal("safespark")
    ),
    expiredCount: v.number(),
    expiredEmails: v.array(v.string()),
    warningCount: v.number(),
    warningEmails: v.array(v.string()),
    reportedAt: v.number(), // Unix timestamp
  })
    .index("by_app", ["app"])
    .index("by_reportedAt", ["reportedAt"]),

  // ---------------------------------------------------------------------
  // Shared cross-app daily screen time.
  //
  // Each app used to keep its own separate timer, so a kid with a "1 hour"
  // limit got an hour of music PLUS an hour of video PLUS an hour of search.
  // These two tables are the single place all five apps read and write, so one
  // limit covers the whole family of apps.
  //
  // Kids are keyed by familyCode + lowercased name — the same cross-app
  // identity basis the kid pass already uses. There is no shared kid id
  // across apps, and adding one would be a migration; name+family is what
  // actually holds today.
  // ---------------------------------------------------------------------

  // One row per kid per day. `day` is a "YYYY-MM-DD" string computed by the
  // CALLING APP in the family's own timezone — central deliberately does no
  // timezone maths, so "today" can't drift between apps.
  kidUsage: defineTable({
    familyCode: v.string(),
    kidName: v.string(), // lowercased
    day: v.string(),
    minutes: v.number(),
    // Which apps contributed, for the parent-facing breakdown.
    byApp: v.optional(v.record(v.string(), v.number())),
    updatedAt: v.number(),
  }).index("by_family_kid_day", ["familyCode", "kidName", "day"]),

  // ---------------------------------------------------------------------
  // Canonical identity for a child across all five apps.
  //
  // Before this, cross-app features matched children by familyCode + typed
  // name. That breaks the moment a parent uses a nickname: one real child was
  // "Bella" in SafeReads/SafeStudy and "Isabella" in SafeTube/SafeTunes, so a
  // shared daily limit would have given her two allowances instead of one —
  // while looking like it worked, because her sister (spelled identically
  // everywhere) was capped correctly.
  //
  // `matchKeys` holds every normalised name that resolves to this child, so
  // aliases are data rather than a special case in code. Apps store the
  // resulting id and stop caring what the child is called locally.
  // ---------------------------------------------------------------------
  kidIdentity: defineTable({
    familyCode: v.string(),
    canonicalName: v.string(), // for display in parent-facing summaries
    matchKeys: v.array(v.string()), // lowercased, trimmed names that map here
    createdAt: v.number(),
    updatedAt: v.optional(v.number()),
  })
    .index("by_family", ["familyCode"]),

  // The combined cap. 0 or absent = unlimited.
  kidDailyLimits: defineTable({
    familyCode: v.string(),
    kidName: v.string(), // lowercased
    dailyLimitMinutes: v.number(),
    updatedAt: v.number(),
  }).index("by_family_kid", ["familyCode", "kidName"]),

  // Family-wide settings every app applies (one record per family). Kids' own
  // universal settings live on `kids`; this is what isn't per-child.
  familySettings: defineTable({
    familyCode: v.string(),
    timezone: v.optional(v.string()),            // IANA; drives allowed hours + day boundaries everywhere
    alertEmails: v.optional(v.array(v.string())), // who gets concern alerts (SafeStudy/SafeSpark)
    updatedAt: v.number(),
  }).index("by_family", ["familyCode"]),

  // ---------------------------------------------------------------------
  // Quiet-days alerts. A kid who used an app most days and then stops cold is
  // often a kid who found a way around it (a real family's daughter had full
  // YouTube on a Family Link Chromebook for weeks and simply stopped opening
  // SafeTube). One row per family + kid + app holds the last silence we
  // emailed about, so each quiet stretch produces exactly one email.
  //
  // app === "all" is a per-kid snooze row (parent paused alerts for that
  // child); it never carries an alert itself.
  // ---------------------------------------------------------------------
  inactivityAlerts: defineTable({
    familyCode: v.string(),
    kidKey: v.string(),             // canonical identity key, e.g. "id:..."
    app: v.string(),                // "safetube" | "safetunes" | ... | "all"
    silenceStartDay: v.optional(v.string()), // first silent day of the alerted stretch
    alertedAt: v.optional(v.number()),
    silentDays: v.optional(v.number()),      // length of the stretch when we emailed
    rearmedAt: v.optional(v.number()),       // activity resumed after an alert
    snoozedUntil: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_family", ["familyCode"])
    .index("by_family_kid_app", ["familyCode", "kidKey", "app"]),

  // ---------------------------------------------------------------------
  // "Check a kid's device". The parent mints a one-time token on the
  // dashboard, opens /check/<token> on the kid's device, and that page reports
  // whether SafeTube's player works and whether regular YouTube is reachable.
  // The token is the only credential on the kid side, so it is single-device
  // (claimed by the first browser that opens it), expires, and only ever
  // exposes this one check's own results.
  // ---------------------------------------------------------------------
  deviceChecks: defineTable({
    familyCode: v.string(),
    parentUserId: v.id("users"),
    token: v.string(),
    createdAt: v.number(),
    expiresAt: v.number(),          // must be opened (claimed) before this
    parentUserAgent: v.optional(v.string()),
    claimedAt: v.optional(v.number()),
    deviceNonce: v.optional(v.string()),
    deviceKind: v.optional(v.string()), // chromebook | android | ios | windows | mac | other
    userAgent: v.optional(v.string()),
    looksLikeParentDevice: v.optional(v.boolean()),
    safeEmbed: v.optional(v.string()),   // "ok" | "failed"
    directEmbed: v.optional(v.string()), // "silent" | "talked"
    manualOpen: v.optional(v.string()),  // "blocked" | "opened"
    completedAt: v.optional(v.number()),
  })
    .index("by_token", ["token"])
    .index("by_parent", ["parentUserId", "createdAt"]),
});
