"use client";

import { useState, useRef, Suspense, useEffect } from "react";
import Link from "next/link";
import { HubHeader, UmbrellaMark } from "@/components/brand/Brand";
import { useConvexAuth, useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { useAuthActions } from "@convex-dev/auth/react";
import AccountForm, { type AccountFormData, type AppSelection } from "@/components/signup/AccountForm";
import {
  PLAN_APP_IDS,
  PLAN_NAME,
  PRICE,
  PRICE_PER_MONTH,
  TRIAL_DAYS,
} from "@/lib/pricing";

/**
 * Signup Page
 *
 * ONE plan (owner decision 2026-11-25): Safe Family, $4.99/month, monthly
 * only, SafeTunes + SafeTube + SafeStudy. There is no app picker and no
 * yearly option; any ?app= / ?plan= / ?interval= query params are ignored.
 *
 * FLOW (depends on ENABLE_UNIFIED_AUTH feature flag):
 *
 * When UNIFIED AUTH is ENABLED:
 * 1. User submits email + password + name
 * 2. We call /api/auth/signup to create centralUser with password hash
 *    (card-free 7-day trial), then sign in with that password so the
 *    parent arrives signed in (fallback: /login?returnTo=/dashboard/family
 *    with the email prefilled)
 * 3a. Promo code entered: sign in with the new password, then call
 *     /api/promo-signup, which checks the code on the server against the
 *     signed-in account -> /success?promo=true (or the trial page if the
 *     code doesn't work)
 * 3b. No code: -> /success?trial=true
 *
 * Google: Convex Auth creates the account with the same 7-day card-free trial
 * (convex/auth.ts afterUserCreatedOrUpdated) and the parent lands on
 * /dashboard/family. Checkout happens only when they choose to subscribe
 * from /account.
 *
 * When UNIFIED AUTH is DISABLED (legacy):
 * 1. User submits email + password + name
 * 2. Promo code: create the account, sign in, /api/promo-signup (as above)
 * 3. Otherwise: redirect directly to Stripe checkout
 */

// Promo codes are checked ONLY on the server (/api/promo-signup against the
// couponCodes table). The browser never holds the list of valid codes.

// Loading fallback for Suspense
function SignupLoading() {
  return (
    <div className="min-h-screen bg-cream flex items-center justify-center">
      <div className="flex flex-col items-center gap-4">
        <UmbrellaMark size="lg" className="animate-pulse" />
        <p className="text-navy/60">Loading...</p>
      </div>
    </div>
  );
}

// LocalStorage key for persisting signup state across OAuth redirect
const SIGNUP_STATE_KEY = "safefamily_signup_state";

// Save signup state to localStorage before OAuth redirect. Its presence is
// what tells the page "this is an OAuth return, continue to checkout".
function saveSignupState(state: { couponCode?: string }) {
  try {
    localStorage.setItem(SIGNUP_STATE_KEY, JSON.stringify({
      ...state,
      timestamp: Date.now(),
    }));
  } catch (e) {
    console.warn("[SignupPage] Failed to save signup state:", e);
  }
}

// Load signup state from localStorage after OAuth redirect
function loadSignupState(): { couponCode?: string } | null {
  try {
    const stored = localStorage.getItem(SIGNUP_STATE_KEY);
    if (!stored) return null;

    const state = JSON.parse(stored);
    // Only use state if it's less than 30 minutes old
    if (Date.now() - state.timestamp > 30 * 60 * 1000) {
      localStorage.removeItem(SIGNUP_STATE_KEY);
      return null;
    }

    return { couponCode: state.couponCode };
  } catch (e) {
    console.warn("[SignupPage] Failed to load signup state:", e);
    return null;
  }
}

// Clear signup state from localStorage
function clearSignupState() {
  try {
    localStorage.removeItem(SIGNUP_STATE_KEY);
  } catch (e) {
    console.warn("[SignupPage] Failed to clear signup state:", e);
  }
}

// Inner component (kept inside Suspense)
function SignupContent() {
  // Convex Auth hooks for Google OAuth
  const { isAuthenticated, isLoading: isAuthLoading } = useConvexAuth();
  const { signIn } = useAuthActions();

  // One plan, always the same three apps. Old ?app= / ?interval= links
  // simply land on this plan.
  const selectedApps: readonly string[] = PLAN_APP_IDS;

  // Loading and error state
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  // Feature flags state
  const [unifiedAuthEnabled, setUnifiedAuthEnabled] = useState(false);

  // Fetch feature flags on mount
  useEffect(() => {
    fetch("/api/feature-flags")
      .then((res) => res.json())
      .then((data) => {
        setUnifiedAuthEnabled(data.flags?.UNIFIED_AUTH === true);
        console.log("[SignupPage] Feature flags loaded:", data.flags);
      })
      .catch((err) => {
        console.warn("[SignupPage] Failed to load feature flags, using defaults:", err);
        // Default to false (legacy flow) if fetch fails
        setUnifiedAuthEnabled(false);
      });
  }, []);

  // Track if we've already processed OAuth return to prevent double-submission
  const [oauthProcessed, setOauthProcessed] = useState(false);

  // Handle OAuth callback - when user returns authenticated after Google OAuth.
  // The account already has its card-free 7-day trial (convex/auth.ts), so
  // go straight to the family dashboard. No checkout here: subscribing is a
  // choice the parent makes later from /account.
  useEffect(() => {
    if (isAuthLoading || oauthProcessed) return;
    if (isAuthenticated && loadSignupState()) {
      setOauthProcessed(true);
      clearSignupState();
      window.location.href = "/dashboard/family";
    }
  }, [isAuthenticated, isAuthLoading, oauthProcessed]);

  // After an email signup we sign the parent in with the password they just
  // typed, so they land on the dashboard already signed in. A promo code also
  // needs that session (the server takes the email from it, never from the
  // form). We continue only once the session is for THAT email (not some
  // earlier account signed in on this browser).
  const [pendingSignIn, setPendingSignIn] = useState<{
    email: string;
    code: string | null;
    newAccount: boolean;
  } | null>(null);
  const currentUser = useQuery(api.accounts.getCurrentUser, isAuthenticated ? {} : "skip");
  const continueStarted = useRef(false);

  // Sign-in didn't work: the account exists, so send them to log in with
  // the email filled in, landing on the family dashboard afterwards.
  const goToLogin = (email: string) => {
    const params = new URLSearchParams({ returnTo: "/dashboard/family", email });
    window.location.href = `/login?${params.toString()}`;
  };

  useEffect(() => {
    if (!pendingSignIn || continueStarted.current) return;
    if (!isAuthenticated || currentUser?.email?.toLowerCase() !== pendingSignIn.email) return;
    continueStarted.current = true;
    const { email, code, newAccount } = pendingSignIn;

    // Plain trial signup: signed in, on to the welcome page -> dashboard.
    if (!code) {
      window.location.href = `/success?trial=true&email=${encodeURIComponent(email)}`;
      return;
    }

    (async () => {
      try {
        const response = await fetch("/api/promo-signup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ promoCode: code }),
        });
        const result = await response.json().catch(() => ({}));
        if (response.ok) {
          window.location.href = "/success?promo=true";
          return;
        }
        if (newAccount) {
          // The account exists with its free trial; the code just didn't apply.
          window.location.href = "/success?trial=true&code=invalid";
          return;
        }
        setError(result.error || "That code didn't work.");
      } catch {
        if (newAccount) {
          window.location.href = "/success?trial=true&code=invalid";
          return;
        }
        setError("We couldn't check the code. Please try again.");
      }
      continueStarted.current = false;
      setPendingSignIn(null);
      setIsLoading(false);
    })();
  }, [pendingSignIn, isAuthenticated, currentUser]);

  // Give up if signing in never completes.
  useEffect(() => {
    if (!pendingSignIn) return;
    const t = setTimeout(() => {
      if (continueStarted.current) return;
      const { email, newAccount } = pendingSignIn;
      if (newAccount) {
        goToLogin(email);
        return;
      }
      setPendingSignIn(null);
      setIsLoading(false);
      setError("We couldn't sign you in to apply the code. Check your password and try again.");
    }, 30000);
    return () => clearTimeout(t);
  }, [pendingSignIn]);

  const startSignIn = (email: string, password: string, code: string | null, newAccount: boolean) => {
    const normalizedEmail = email.toLowerCase().trim();
    try {
      localStorage.setItem("safefamily_remembered_email", normalizedEmail);
    } catch {
      /* storage blocked */
    }
    setPendingSignIn({ email: normalizedEmail, code: code ? code.trim().toUpperCase() : null, newAccount });
    // Don't await: the promise can hang across the auth websocket reconnect
    // (same as /login). The effect above continues once the session lands.
    signIn("password", { email: normalizedEmail, password, flow: "signIn" }).catch((err: unknown) => {
      console.error("[SignupPage] Sign-in after signup failed:", err);
      if (newAccount) {
        goToLogin(normalizedEmail);
        return;
      }
      setPendingSignIn(null);
      setIsLoading(false);
      setError("This email is already registered and that password didn't match. Please log in instead.");
    });
  };

  // The plan's apps, as the AccountForm's chip list.
  const appSelection: AppSelection = {
    safetunes: selectedApps.includes("safetunes"),
    safetube: selectedApps.includes("safetube"),
    safereads: false,
    safestudy: selectedApps.includes("safestudy"),
  };

  // Handle form submission
  const handleSubmit = async (data: AccountFormData) => {
    setIsLoading(true);
    setError("");
    // A stale Google-return marker must not hijack this email signup.
    clearSignupState();

    // Any code is tried against the server; the browser can't tell which are valid.
    const promoCode = data.couponCode?.trim() || "";
    const hasPromoCode = promoCode.length > 0;
    // We MUST create a central user if unified auth is on, or a code was
    // entered (redeeming needs a signed-in account).
    const needsCentralUser = unifiedAuthEnabled || hasPromoCode;

    if (needsCentralUser) {
      try {
        const signupResponse = await fetch("/api/auth/signup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: data.email,
            password: data.password,
            name: data.name,
          }),
        });

        const signupResult = await signupResponse.json();

        if (!signupResponse.ok) {
          if (signupResult.code === "USER_EXISTS" || signupResponse.status === 409) {
            if (hasPromoCode) {
              // Existing account + code: sign in with their password, then redeem.
              startSignIn(data.email, data.password, promoCode, false);
              return;
            }
            // User already exists — they're upgrading from trial, skip to checkout
            console.log("[SignupPage] User exists — proceeding to Stripe checkout for upgrade");
            // Fall through to Stripe checkout below
          } else {
            throw new Error(signupResult.error || "Failed to create account");
          }
        } else {
          // New account (card-less free trial): sign in with the password
          // just typed, then /success -> /dashboard/family (or redeem the
          // code first). Falls back to /login with the email prefilled.
          startSignIn(data.email, data.password, hasPromoCode ? promoCode : null, true);
          return;
        }
      } catch (err) {
        console.error("[SignupPage] Account creation error:", err);
        setError(
          err instanceof Error ? err.message : "Failed to create account. Please try again."
        );
        setIsLoading(false);
        return;
      }
    } else {
      console.log("[SignupPage] Unified auth disabled - using legacy flow (direct to checkout)");
    }

    // Regular Stripe checkout flow
    try {
      console.log("[SignupPage] Proceeding to checkout...");

      // The checkout API decides the plan and price (Safe Family monthly);
      // only the email is used from this body.
      const response = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: data.email,
          name: data.name,
        }),
      });

      if (!response.ok) {
        // Try to parse error response, handle empty body gracefully
        let errorMessage = "Failed to create checkout session";
        try {
          const text = await response.text();
          if (text) {
            const errorData = JSON.parse(text);
            errorMessage = errorData.error || errorMessage;
          }
        } catch {
          // If parsing fails, use status-based message
          if (response.status === 429) {
            errorMessage = "Too many requests. Please wait a moment and try again.";
          }
        }
        throw new Error(errorMessage);
      }

      const { url } = await response.json();

      if (url) {
        // Redirect to Stripe checkout
        window.location.href = url;
      } else {
        throw new Error("No checkout URL returned");
      }
    } catch (err) {
      console.error("[SignupPage] Checkout error:", err);
      setError(
        err instanceof Error ? err.message : "Failed to start checkout. Please try again."
      );
      setIsLoading(false);
    }
  };

  // Handle Google sign-in with Convex Auth. Same card-free 7-day trial as
  // email signup; the parent lands on the family dashboard.
  const handleGoogleSignIn = async () => {
    setIsLoading(true);
    setError("");

    try {
      // Already signed in (e.g. came back to /signup): nothing to create.
      if (isAuthenticated) {
        setOauthProcessed(true);
        clearSignupState();
        window.location.href = "/dashboard/family";
        return;
      }

      // Marks the return trip from Google as a signup (see the effect above).
      // Promo codes aren't taken with Google: the form's code box is for the
      // email path.
      saveSignupState({});

      await signIn("google", { redirectTo: "/signup" });
    } catch (err) {
      console.error("[SignupPage] Google signin error:", err);
      setError("Google sign-in failed. Please try again.");
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-cream">
      {/* Header */}
      <HubHeader
        right={
          <Link href="/login" className="font-semibold text-navy/60 hover:text-navy whitespace-nowrap">
            Sign in
          </Link>
        }
      />

      {/* Main content. One presentation of the plan (the card) beside the
          form; on a phone the short card sits above the form. */}
      <main className="container mx-auto px-4 sm:px-6 py-6 sm:py-10 pb-16">
        <div className="max-w-md lg:max-w-4xl mx-auto grid gap-6 lg:gap-8 lg:grid-cols-2 lg:items-start">
          <div className="card-soft p-6 sm:p-8">
            <UnifiedPlanSummary />
          </div>
          <AccountForm
            selectedApps={appSelection}
            hidePrice={true}
            hideAppSummary={true}
            onSubmit={handleSubmit}
            onGoogleSignIn={handleGoogleSignIn}
            error={error}
            isLoading={isLoading}
            showPromoCode={true}
          />
        </div>
      </main>

      {/* Minimal footer */}
      <footer className="border-t border-navy/10 py-6 bg-white">
        <div className="container mx-auto px-6">
          <p className="text-center text-sm text-navy/50">
            &copy; {new Date().getFullYear()} Safe Family. All rights reserved.
          </p>
        </div>
      </footer>
    </div>
  );
}

// The one plan: Safe Family, $4.99/month, SafeTunes + SafeTube + SafeStudy.
// Price text comes from lib/pricing.ts. No interval toggle — monthly only.
// This card is the only place the signup page lists the apps.
function UnifiedPlanSummary() {
  const apps = [
    { name: "SafeTunes", what: "Music you approve, on Apple Music", color: "#7C4DE0" },
    { name: "SafeTube", what: "YouTube channels you pick, no feed", color: "#F0603A" },
    { name: "SafeStudy", what: "Safe search and a homework helper", color: "#2F6BF0" },
  ];
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-xl font-bold text-navy">{PLAN_NAME}</h2>
        <p className="whitespace-nowrap">
          <span className="text-2xl font-bold text-navy">{PRICE}</span>
          <span className="text-navy/60">/month</span>
        </p>
      </div>
      <p className="text-sm text-navy/60 mt-1 mb-4">Three apps for the whole family, one plan.</p>

      <ul className="space-y-3 mb-4">
        {apps.map((app) => (
          <li key={app.name} className="flex items-center gap-3">
            <span className="h-2.5 w-2.5 rounded-full flex-shrink-0" style={{ background: app.color }} aria-hidden="true" />
            <span className="text-sm text-navy/80">
              <span className="font-semibold text-navy">{app.name}</span> &middot; {app.what}
            </span>
          </li>
        ))}
      </ul>

      <p className="text-xs text-navy/55 border-t border-navy/10 pt-3">
        {TRIAL_DAYS} days free, then {PRICE_PER_MONTH}. Cancel anytime. 30-day money-back guarantee.
      </p>
    </div>
  );
}

// Main page component with Suspense wrapper
export default function SignupPage() {
  return (
    <Suspense fallback={<SignupLoading />}>
      <SignupContent />
    </Suspense>
  );
}
