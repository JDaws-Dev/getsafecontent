import { NextResponse } from "next/server";
import { convexAuthNextjsToken } from "@convex-dev/auth/nextjs/server";
import { fetchQuery } from "convex/nextjs";
import { api } from "../../../../../convex/_generated/api";

const CONVEX_SITE_URL = process.env.NEXT_PUBLIC_CONVEX_URL?.replace(".cloud", ".site");
const ADMIN_KEY = process.env.ADMIN_API_KEY || process.env.ADMIN_KEY;

/**
 * Generate the app login (parent JWT) for the parent who is signed in here.
 *
 * POST /api/oauth/generate-token (no body needed)
 *
 * Called by the /oauth page and AppSessionBridge after the parent signs in on
 * getsafefamily.com. The email comes ONLY from the signed-in session: an email
 * in the request body is ignored. Before 2026-11-29 the body's email was
 * trusted, so anyone could get a parent login for any email address.
 */
export async function POST() {
  try {
    let email: string | null = null;
    try {
      const token = await convexAuthNextjsToken();
      if (token) {
        const user = await fetchQuery(api.accounts.getCurrentUser, {}, { token });
        if (user?.email) email = String(user.email).trim().toLowerCase();
      }
    } catch {
      /* no session */
    }

    if (!email) {
      return NextResponse.json(
        { success: false, error: "Please sign in again." },
        { status: 401 }
      );
    }

    if (!ADMIN_KEY) {
      console.error("[generate-token] ADMIN_KEY not configured");
      return NextResponse.json(
        { success: false, error: "Server configuration error" },
        { status: 500 }
      );
    }

    // Call the Convex backend to generate the JWT
    const response = await fetch(`${CONVEX_SITE_URL}/generateOAuthToken`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-admin-key": ADMIN_KEY,
      },
      body: JSON.stringify({ email }),
    });

    const result = await response.json();

    if (!response.ok) {
      console.error("[generate-token] Backend error:", result);
      return NextResponse.json(
        { success: false, error: result.error || "Failed to generate token" },
        { status: response.status }
      );
    }

    return NextResponse.json(result);
  } catch (error) {
    console.error("[generate-token] Error:", error);
    return NextResponse.json(
      { success: false, error: "Internal server error" },
      { status: 500 }
    );
  }
}
