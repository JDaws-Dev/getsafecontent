/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as adminDashboard from "../adminDashboard.js";
import type * as adminSetKidPin from "../adminSetKidPin.js";
import type * as adminUserEmail from "../adminUserEmail.js";
import type * as ai_channelReview from "../ai/channelReview.js";
import type * as blockedSearches from "../blockedSearches.js";
import type * as channelRequests from "../channelRequests.js";
import type * as channels from "../channels.js";
import type * as crons from "../crons.js";
import type * as deleteUser from "../deleteUser.js";
import type * as emails from "../emails.js";
import type * as extensionApi from "../extensionApi.js";
import type * as familySync from "../familySync.js";
import type * as grantLifetime from "../grantLifetime.js";
import type * as http from "../http.js";
import type * as httpRateLimit from "../httpRateLimit.js";
import type * as identity from "../identity.js";
import type * as kidPass from "../kidPass.js";
import type * as kidPlaylists from "../kidPlaylists.js";
import type * as kidProfiles from "../kidProfiles.js";
import type * as kidSession from "../kidSession.js";
import type * as playability from "../playability.js";
import type * as playbackAlerts from "../playbackAlerts.js";
import type * as provisionUser from "../provisionUser.js";
import type * as rateLimit from "../rateLimit.js";
import type * as safeAuth from "../safeAuth.js";
import type * as setSubscriptionStatus from "../setSubscriptionStatus.js";
import type * as setupOnboarding from "../setupOnboarding.js";
import type * as sharedScreenTime from "../sharedScreenTime.js";
import type * as stripe from "../stripe.js";
import type * as stripeActions from "../stripeActions.js";
import type * as subscriptionEvents from "../subscriptionEvents.js";
import type * as supportTrial from "../supportTrial.js";
import type * as syncFamilyCode from "../syncFamilyCode.js";
import type * as timeLimits from "../timeLimits.js";
import type * as trialExpiration from "../trialExpiration.js";
import type * as trialExpirationActions from "../trialExpirationActions.js";
import type * as userSync from "../userSync.js";
import type * as users from "../users.js";
import type * as videoRequests from "../videoRequests.js";
import type * as videos from "../videos.js";
import type * as watchHistory from "../watchHistory.js";
import type * as youtubeCache from "../youtubeCache.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  adminDashboard: typeof adminDashboard;
  adminSetKidPin: typeof adminSetKidPin;
  adminUserEmail: typeof adminUserEmail;
  "ai/channelReview": typeof ai_channelReview;
  blockedSearches: typeof blockedSearches;
  channelRequests: typeof channelRequests;
  channels: typeof channels;
  crons: typeof crons;
  deleteUser: typeof deleteUser;
  emails: typeof emails;
  extensionApi: typeof extensionApi;
  familySync: typeof familySync;
  grantLifetime: typeof grantLifetime;
  http: typeof http;
  httpRateLimit: typeof httpRateLimit;
  identity: typeof identity;
  kidPass: typeof kidPass;
  kidPlaylists: typeof kidPlaylists;
  kidProfiles: typeof kidProfiles;
  kidSession: typeof kidSession;
  playability: typeof playability;
  playbackAlerts: typeof playbackAlerts;
  provisionUser: typeof provisionUser;
  rateLimit: typeof rateLimit;
  safeAuth: typeof safeAuth;
  setSubscriptionStatus: typeof setSubscriptionStatus;
  setupOnboarding: typeof setupOnboarding;
  sharedScreenTime: typeof sharedScreenTime;
  stripe: typeof stripe;
  stripeActions: typeof stripeActions;
  subscriptionEvents: typeof subscriptionEvents;
  supportTrial: typeof supportTrial;
  syncFamilyCode: typeof syncFamilyCode;
  timeLimits: typeof timeLimits;
  trialExpiration: typeof trialExpiration;
  trialExpirationActions: typeof trialExpirationActions;
  userSync: typeof userSync;
  users: typeof users;
  videoRequests: typeof videoRequests;
  videos: typeof videos;
  watchHistory: typeof watchHistory;
  youtubeCache: typeof youtubeCache;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
