import { NextResponse } from "next/server";
import { convexAuthNextjsToken } from "@convex-dev/auth/nextjs/server";
import { fetchQuery } from "convex/nextjs";
import { api } from "../../../../convex/_generated/api";
import { checkRateLimit } from "@/lib/ratelimit";

/**
 * Promo (lifetime code) redemption.
 *
 * SECURITY (2026-11-29): this used to take ANY email from the request body,
 * check the code against a list hardcoded in the browser bundle, and grant
 * lifetime to that email on every app, with no sign-in and no usage limit.
 * Now:
 *   - the parent must be signed in; the email comes ONLY from the session
 *     (any email in the body is ignored),
 *   - the code is validated on the server against the couponCodes table
 *     (active, expiry, usage limit) and one use is consumed atomically, via
 *     the key-gated Convex route /redeemLifetimeCode (convex/lifetimeCodes.ts),
 *   - only the live apps are granted: SafeTunes, SafeTube, SafeStudy.
 *
 * POST body: { promoCode: string }
 */

// Admin key for authenticating with app admin endpoints
const ADMIN_KEY = process.env.ADMIN_API_KEY;

if (!ADMIN_KEY) {
  console.warn("ADMIN_API_KEY not set - promo provisioning will fail");
}

// Marketing endpoint (the CENTRAL auth hub)
const CENTRAL_AUTH_ENDPOINT = "https://adamant-crow-705.convex.site";

// App admin endpoint URLs. Only the live apps (SafeReads/SafeSpark are
// retired, src/lib/retiredApps.ts).
type AppName = "safetunes" | "safetube" | "safestudy";
const ALL_APPS: AppName[] = ["safetunes", "safetube", "safestudy"];

const APP_ENDPOINTS: Record<AppName, string> = {
  safetunes: "https://formal-chihuahua-623.convex.site",
  safetube: "https://rightful-rabbit-333.convex.site",
  safestudy: "https://strong-scorpion-227.convex.site",
};

// Timeout for provisioning calls
const PROVISION_TIMEOUT_MS = 5000;

// Helper to fetch with timeout
async function fetchWithTimeout(
  url: string,
  options?: RequestInit,
  timeoutMs: number = PROVISION_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Get central user data including passwordHash
async function getCentralUser(
  email: string
): Promise<{
  exists: boolean;
  passwordHash?: string;
  name?: string;
  error?: string;
}> {
  if (!ADMIN_KEY) {
    return { exists: false, error: "ADMIN_API_KEY not configured" };
  }

  const encodedEmail = encodeURIComponent(email.toLowerCase());
  const encodedKey = encodeURIComponent(ADMIN_KEY);
  const url = `${CENTRAL_AUTH_ENDPOINT}/getCentralUser?email=${encodedEmail}&key=${encodedKey}`;

  try {
    const response = await fetchWithTimeout(url);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { exists: false, error: `HTTP ${response.status} - ${body}` };
    }
    const data = await response.json();
    return {
      exists: data.exists,
      passwordHash: data.passwordHash,
      name: data.name,
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { exists: false, error: `Timeout after ${PROVISION_TIMEOUT_MS}ms` };
    }
    return {
      exists: false,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

// Helper to provision access to a single app via /provisionUser
async function provisionApp(
  email: string,
  passwordHash: string,
  name: string | undefined,
  app: AppName,
  familyCode?: string
): Promise<{ success: boolean; familyCode?: string; error?: string }> {
  if (!ADMIN_KEY) {
    return { success: false, error: "ADMIN_API_KEY not configured" };
  }

  const encodedKey = encodeURIComponent(ADMIN_KEY);
  const endpoint = APP_ENDPOINTS[app];
  const url = `${endpoint}/provisionUser?key=${encodedKey}`;

  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: email.toLowerCase(),
          passwordHash,
          name: name || null,
          subscriptionStatus: "lifetime",
          entitledToThisApp: true,
          ...(familyCode ? { familyCode } : {}),
        }),
      },
      PROVISION_TIMEOUT_MS
    );

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return { success: false, error: `HTTP ${response.status} - ${body}` };
    }
    // Extract familyCode from response
    try {
      const data = await response.json();
      return { success: true, familyCode: data.familyCode };
    } catch {
      return { success: true };
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { success: false, error: `Timeout after ${PROVISION_TIMEOUT_MS}ms` };
    }
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

export async function POST(req: Request) {
  try {
    try {
      const rateLimitResult = await checkRateLimit("signup", req);
      if ("status" in rateLimitResult) return rateLimitResult;
    } catch (rateLimitError) {
      console.error("[Promo Signup] Rate limit check failed:", rateLimitError);
    }

    // 1. Who is asking: the signed-in session, never the body.
    const token = await convexAuthNextjsToken();
    if (!token) {
      return NextResponse.json({ error: "Please sign in first." }, { status: 401 });
    }
    const currentUser = await fetchQuery(api.accounts.getCurrentUser, {}, { token }).catch(() => null);
    const email = currentUser?.email?.toLowerCase().trim();
    if (!email) {
      return NextResponse.json({ error: "Please sign in first." }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const promoCode = typeof body?.promoCode === "string" ? body.promoCode.trim().toUpperCase() : "";
    if (!promoCode || promoCode.length > 64) {
      return NextResponse.json({ error: "Promo code is required" }, { status: 400 });
    }

    if (!ADMIN_KEY) {
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }

    // 2. Validate + consume the code on the server (couponCodes table).
    let redeem: { success?: boolean; reason?: string; error?: string; alreadyLifetime?: boolean };
    try {
      const res = await fetchWithTimeout(`${CENTRAL_AUTH_ENDPOINT}/redeemLifetimeCode`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-key": ADMIN_KEY },
        body: JSON.stringify({ email, code: promoCode }),
      });
      redeem = await res.json().catch(() => ({}));
      if (!res.ok || !redeem.success) {
        return NextResponse.json(
          { error: redeem.reason || "That code isn't valid." },
          { status: res.status === 401 || res.status >= 500 ? 500 : 400 }
        );
      }
    } catch (err) {
      console.error("[Promo Signup] Redeem call failed:", err);
      return NextResponse.json({ error: "Couldn't check the code. Please try again." }, { status: 500 });
    }

    console.log(`[Promo Signup] Lifetime code redeemed for ${email}`);

    // 3. Push lifetime to each live app. Needs the password hash; Google-only
    // accounts have none, so their apps pick up the status from the hub at
    // sign-in instead.
    const centralUser = await getCentralUser(email);
    if (!centralUser.exists || !centralUser.passwordHash) {
      return NextResponse.json({
        success: true,
        subscriptionStatus: "lifetime",
        provisioned: [],
        failed: [],
        message: "Lifetime access is on your account.",
      });
    }

    // First app generates the family code, the rest reuse it (or the hub's own).
    const results: { app: AppName; success: boolean; familyCode?: string; error?: string }[] = [];
    let sharedFamilyCode: string | undefined = currentUser?.familyCode ?? undefined;

    for (const app of ALL_APPS) {
      const result = await provisionApp(email, centralUser.passwordHash, centralUser.name, app, sharedFamilyCode);
      results.push({ app, ...result });
      if (result.success && result.familyCode && !sharedFamilyCode) {
        sharedFamilyCode = result.familyCode;
      }
    }

    const failures = results.filter((r) => !r.success);
    const successes = results.filter((r) => r.success);
    console.log(`[Promo Signup] Provisioning for ${email}:`, {
      successes: successes.length,
      failures: failures.map((f) => `${f.app}: ${f.error}`),
    });

    // The hub account is already lifetime; app failures can be retried by an
    // admin (forceProvision), so this is still a success for the parent.
    return NextResponse.json({
      success: true,
      subscriptionStatus: "lifetime",
      provisioned: successes.map((s) => s.app),
      failed: failures.map((f) => f.app),
      message:
        failures.length > 0
          ? `Provisioned ${successes.length}/${results.length} apps. Some apps may need manual provisioning.`
          : "Lifetime access granted to all apps!",
    });
  } catch (error) {
    console.error("[Promo Signup] Error:", error);
    return NextResponse.json(
      { error: "Failed to complete promo signup. Please try again." },
      { status: 500 }
    );
  }
}
