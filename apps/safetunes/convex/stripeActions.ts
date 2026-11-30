"use node";

import { action, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import Stripe from "stripe";
import { verifyMarketingToken } from "./safeAuth";

// Where Stripe sends parents back to. getsafetunes.com is gone for good, so a
// SITE_URL still pointing there (or unset) falls back to the hub mount.
function siteUrl(): string {
  const raw = (process.env.SITE_URL || "").trim().replace(/\/+$/, "");
  if (!raw || /getsafetunes\.com/i.test(raw)) return "https://getsafefamily.com/tunes";
  return raw;
}

// Create Stripe Checkout Session - MONTHLY ONLY
export const createCheckoutSession = internalAction({
  args: {
    email: v.string(),
    priceId: v.string(),
  },
  handler: async (ctx, args) => {
    // Check if Stripe secret key is configured
    if (!process.env.STRIPE_SECRET_KEY) {
      console.error("STRIPE_SECRET_KEY is not set in environment variables");
      throw new Error("Stripe is not configured. Please contact support.");
    }

    // Initialize Stripe inside the handler to access environment variables
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
      apiVersion: "2024-11-20.acacia",
    });

    console.log("Creating Stripe checkout session for:", args.email);
    console.log("Price ID:", args.priceId);

    try {
      // Check if customer already exists in Stripe
      const existingCustomers = await stripe.customers.list({
        email: args.email,
        limit: 1,
      });

      const existingCustomer = existingCustomers.data[0];
      let hasHadSubscription = false;

      if (existingCustomer) {
        // DUPLICATE SUBSCRIPTION PROTECTION
        // Check if customer already has an active or trialing subscription - BLOCK if so
        const activeSubscriptions = await stripe.subscriptions.list({
          customer: existingCustomer.id,
          status: "active",
          limit: 1,
        });
        const trialingSubscriptions = await stripe.subscriptions.list({
          customer: existingCustomer.id,
          status: "trialing",
          limit: 1,
        });

        if (activeSubscriptions.data.length > 0 || trialingSubscriptions.data.length > 0) {
          console.log(`[Checkout] BLOCKED duplicate subscription for ${args.email} - already has active/trialing subscription`);
          throw new Error("You already have an active subscription. Go to Settings to manage it.");
        }

        // Check if this customer has ever had a subscription (active, trialing, or cancelled)
        const allSubscriptions = await stripe.subscriptions.list({
          customer: existingCustomer.id,
          status: "all",
          limit: 1,
        });
        hasHadSubscription = allSubscriptions.data.length > 0;
        console.log(`Found existing customer ${existingCustomer.id}, hasHadSubscription: ${hasHadSubscription}`);
      }

      // Build checkout session options
      const sessionOptions: Stripe.Checkout.SessionCreateParams = {
        mode: "subscription",
        payment_method_types: ["card"],
        line_items: [
          {
            price: args.priceId,
            quantity: 1,
          },
        ],
        success_url: `${siteUrl()}/onboarding?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${siteUrl()}/signup?canceled=true`,
        // `apps` lets every shared-account webhook tell which app a purchase is
        // for, so only SafeTunes acts on a SafeTunes checkout (no cross-wired
        // confirmation emails). Keep in sync with subscription_data.metadata below.
        metadata: {
          email: args.email,
          apps: "safetunes",
        },
      };

      // Use existing customer or create new one
      if (existingCustomer) {
        sessionOptions.customer = existingCustomer.id;
      } else {
        sessionOptions.customer_email = args.email;
      }

      // Only add trial for NEW customers who haven't had a subscription before
      if (!hasHadSubscription) {
        sessionOptions.subscription_data = {
          trial_period_days: 7,
          metadata: {
            email: args.email,
            apps: "safetunes",
          },
        };
        console.log("Adding 7-day trial for new customer");
      } else {
        sessionOptions.subscription_data = {
          metadata: {
            email: args.email,
            apps: "safetunes",
          },
        };
        console.log("Skipping trial for returning customer");
      }

      const session = await stripe.checkout.sessions.create(sessionOptions);

      console.log("Checkout session created successfully:", session.id);
      return { sessionId: session.id, url: session.url };
    } catch (error) {
      console.error("Error creating checkout session:", error);
      console.error("Error details:", JSON.stringify(error, null, 2));
      throw new Error(`Failed to create checkout session: ${error.message || 'Unknown error'}`);
    }
  },
});

// Create customer portal session for subscription management
export const createPortalSession = internalAction({
  args: {
    stripeCustomerId: v.string(),
  },
  handler: async (ctx, args) => {
    // Initialize Stripe inside the handler to access environment variables
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      apiVersion: "2024-11-20.acacia",
    });

    try{
      const session = await stripe.billingPortal.sessions.create({
        customer: args.stripeCustomerId,
        return_url: 'https://getsafefamily.com/dashboard/tunes',
      });

      return { url: session.url };
    } catch (error) {
      console.error("Error creating portal session:", error);
      throw new Error("Failed to create portal session");
    }
  },
});

// Get invoice history for a customer
export const getInvoiceHistory = action({
  args: {
    stripeCustomerId: v.string(),
    limit: v.optional(v.number()),
    userToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Only the signed-in parent, and only for THEIR Stripe customer — before
    // this any customer id returned that family's invoices.
    const verified = await verifyMarketingToken(args.userToken, process.env.MARKETING_JWT_SECRET);
    if (!verified) throw new Error("Please sign in again.");
    const me = await ctx.runQuery(internal.users.getUserByEmailInternal, { email: verified.email });
    if (!me || !me.stripeCustomerId || me.stripeCustomerId !== args.stripeCustomerId) {
      throw new Error("You don't have access to that.");
    }

    // Initialize Stripe inside the handler to access environment variables
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      apiVersion: "2024-11-20.acacia",
    });

    try {
      const invoices = await stripe.invoices.list({
        customer: args.stripeCustomerId,
        limit: Math.min(Math.max(args.limit || 12, 1), 100), // Default to last 12 invoices (1 year of monthly billing)
      });

      // Map to a simpler format for frontend consumption
      return invoices.data.map((invoice) => ({
        id: invoice.id,
        number: invoice.number,
        created: invoice.created * 1000, // Convert to milliseconds
        amountDue: invoice.amount_due,
        amountPaid: invoice.amount_paid,
        currency: invoice.currency,
        status: invoice.status,
        paidAt: invoice.status_transitions.paid_at ? invoice.status_transitions.paid_at * 1000 : null,
        hostedInvoiceUrl: invoice.hosted_invoice_url,
        invoicePdf: invoice.invoice_pdf,
        periodStart: invoice.period_start * 1000,
        periodEnd: invoice.period_end * 1000,
        description: invoice.lines.data[0]?.description || 'SafeTunes Subscription',
      }));
    } catch (error) {
      console.error("Error fetching invoices:", error);
      throw new Error("Failed to fetch invoice history");
    }
  },
});
