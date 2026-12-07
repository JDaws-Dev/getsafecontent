import { isEmbedded, shouldRedirectToHubDashboard, topNavigate, HUB_DASHBOARD } from '../lib/embed';
import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useQuery, useMutation, useAction } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '../contexts/AuthContext';

// Components
import YouTubeSearch from '../components/admin/YouTubeSearch';
import ContentLibrary from '../components/admin/ContentLibrary';
import VideoRequests from '../components/admin/VideoRequests';
import Settings from '../components/admin/Settings';
import GettingStarted from '../components/admin/GettingStarted';
import PlaybackAlertBanner from '../components/admin/PlaybackAlertBanner';
import UpgradePrompt from '../components/UpgradePrompt';
import { SafeFamilyParentSwitcher } from '../components/SafeFamilySwitcher';

// The in-app section tabs share one look across all five Safe Family apps:
// 44px tall, 14px semibold, icon + label, accent text + 2px accent underline
// when active, navy at 60% when not.
const subNavTab = (active) =>
  `inline-flex h-11 items-center gap-2 whitespace-nowrap border-b-2 px-4 text-sm font-semibold transition-colors ${
    active ? 'border-accent-600 text-accent-600' : 'border-transparent text-brand-navy/60 hover:text-brand-navy'
  }`;

export default function AdminDashboard() {
  const navigate = useNavigate();
  const { user: centralUser, token, isAuthenticated, isLoading: sessionPending, logout } = useAuth();
  const [copiedCode, setCopiedCode] = useState(false);

  // Get local SafeTube user data by email
  const localUser = useQuery(
    api.userSync.getSafeTubeUserByEmail,
    centralUser?.email && token ? { userToken: token } : "skip"
  );

  // Auto-provision: if JWT-authenticated but no local user record, create one
  const ensureUser = useMutation(api.userSync.ensureSafeTubeUser);
  const [provisionAttempted, setProvisionAttempted] = useState(false);

  // Pull the authoritative family code off the verified login token onto the
  // local users row (docs/UNIFIED-IDENTITY.md) — replaces local code generation.
  // Idempotent, fires once. Soft/no-op until MARKETING_JWT_SECRET is set; safe before.
  const syncIdentity = useMutation(api.identity.syncIdentityFromToken);
  const [identitySynced, setIdentitySynced] = useState(false);

  useEffect(() => {
    if (
      !sessionPending &&
      isAuthenticated &&
      centralUser?.email &&
      localUser === null &&
      !provisionAttempted
    ) {
      console.log('[AdminDashboard] Local user not found for', centralUser.email, '- auto-provisioning...');
      setProvisionAttempted(true);
      ensureUser({
        userToken: token ?? undefined,
        name: centralUser.name || centralUser.email.split('@')[0],
      }).then((result) => {
        console.log('[AdminDashboard] Auto-provisioned local user:', result);
      }).catch((err) => {
        console.error('[AdminDashboard] Failed to auto-provision local user:', err);
      });
    }
  }, [sessionPending, isAuthenticated, centralUser, localUser, provisionAttempted, ensureUser, token]);

  // Once the local user exists and we hold a verified token, sync the unified
  // family code from the token onto the local row (idempotent, fires once).
  useEffect(() => {
    if (!token || identitySynced || !localUser) return;
    setIdentitySynced(true);
    syncIdentity({ userToken: token })
      .then((result) => console.log('[AdminDashboard] Identity sync:', result))
      .catch((err) => console.warn('[AdminDashboard] Identity sync skipped:', err?.message ?? err));
  }, [token, identitySynced, localUser, syncIdentity]);

  // Combine central auth data with local user data
  const currentUser = localUser ? {
    ...localUser,
    // Override subscription status from central auth (source of truth)
    subscriptionStatus: centralUser?.subscriptionStatus || localUser.subscriptionStatus,
    entitledApps: centralUser?.entitledApps || [],
  } : null;

  // Subscription sync now runs app-wide from <SubscriptionSync /> in App.jsx,
  // so it covers parents who never reach this dashboard.
  const setTimezone = useMutation(api.users.setTimezone);

  const copyFamilyCode = async () => {
    if (userData?.familyCode) {
      await navigator.clipboard.writeText(userData.familyCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    }
  };

  // Use the current user from Convex Auth as userData
  const userData = currentUser;

  // Kids are added once, on the main site's Family page, and copied in here.
  // SafeTube's own setup screen asked for them again and made duplicates
  // (Dec 2026), so new parents skip it: mark setup done and stay here.
  const completeOnboarding = useMutation(api.users.completeOnboarding);
  const markedSetupRef = useRef(false);
  useEffect(() => {
    if (markedSetupRef.current || !userData?._id || userData.onboardingCompleted !== false || !token) return;
    markedSetupRef.current = true;
    completeOnboarding({ userId: userData._id, userToken: token }).catch((e) => console.error('Could not mark setup done:', e));
  }, [userData?._id, userData?.onboardingCompleted, token, completeOnboarding]);

  // Mirror the hub's universal family settings (kid PINs, paused, requests,
  // colour, age) onto this app's kid profiles. Once per load, fire-and-forget:
  // a failed pull just leaves the last-known settings in place.
  const pullFamilySync = useAction(api.familySync.pull);
  const [familySyncPulled, setFamilySyncPulled] = useState(false);
  useEffect(() => {
    const familyCode = userData?.familyCode;
    if (!familyCode || familySyncPulled) return;
    setFamilySyncPulled(true);
    pullFamilySync({ familyCode })
      .then((result) => console.log('[AdminDashboard] Family sync:', result))
      .catch((err) => console.warn('[AdminDashboard] Family sync skipped:', err?.message ?? err));
  }, [userData?.familyCode, familySyncPulled, pullFamilySync]);

  // Active tab - consolidated from 8 to 4 tabs
  const [activeTab, setActiveTab] = useState('home');
  // One admin: inside the hub's dashboard iframe we hide our own chrome; opened
  // directly under the hub we hand off to the single dashboard.
  const embedded = isEmbedded();
  useEffect(() => {
    if (shouldRedirectToHubDashboard()) window.location.replace(HUB_DASHBOARD);
  }, []);
  const [showMobileMenu, setShowMobileMenu] = useState(false);

  // Content tab has sub-tabs: 'add' or 'library'
  const [contentSubTab, setContentSubTab] = useState('add');

  // Selected kid profile for adding content
  const [selectedKidId, setSelectedKidId] = useState(null);

  // Get kid profiles
  const kidProfiles = useQuery(
    api.kidProfiles.getKidProfiles,
    userData?._id ? { userId: userData._id, userToken: token ?? undefined } : 'skip'
  );

  // Get pending requests count for badge
  const pendingVideoRequests = useQuery(
    api.videoRequests.getPendingRequests,
    userData?._id ? { userId: userData._id, userToken: token ?? undefined } : 'skip'
  );
  const pendingChannelRequests = useQuery(
    api.channelRequests.getPendingRequests,
    userData?._id ? { userId: userData._id, userToken: token ?? undefined } : 'skip'
  );

  const pendingRequestsCount = (pendingVideoRequests?.length || 0) + (pendingChannelRequests?.length || 0);

  // Note: User syncing is now handled by afterUserCreatedOrUpdated callback in auth.ts

  // Auto-detect and save user's timezone
  useEffect(() => {
    // Parent-only on the server, so wait for the login token.
    if (userData?._id && !userData?.timezone && token) {
      const detectedTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (detectedTimezone) {
        setTimezone({ userId: userData._id, timezone: detectedTimezone, userToken: token })
          .catch((err) => console.warn('[AdminDashboard] Timezone save skipped:', err?.message ?? err));
      }
    }
  }, [userData, setTimezone, token]);

  // Set first kid as selected by default
  useEffect(() => {
    if (kidProfiles?.length > 0 && !selectedKidId) {
      setSelectedKidId(kidProfiles[0]._id);
    }
  }, [kidProfiles, selectedKidId]);

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  // Redirect to login if not authenticated after loading
  useEffect(() => {
    if (!sessionPending && !isAuthenticated) {
      navigate('/login');
    }
  }, [sessionPending, isAuthenticated, navigate]);

  if (sessionPending) {
    return (
      <div className="min-h-screen bg-brand-cream flex items-center justify-center">
        <div className="text-center">
          <div className="w-16 h-16 bg-accent-500 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg">
            <svg className="w-8 h-8 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <div className="text-gray-600 text-lg">Loading session...</div>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen bg-brand-cream flex items-center justify-center">
        <div className="text-center">
          <div className="w-16 h-16 bg-accent-500 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg">
            <svg className="w-8 h-8 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <div className="text-gray-600 text-lg">Redirecting to login...</div>
        </div>
      </div>
    );
  }

  if (!userData) {
    return (
      <div className="min-h-screen bg-brand-cream flex items-center justify-center">
        <div className="text-center">
          <div className="w-16 h-16 bg-accent-500 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg">
            <svg className="w-8 h-8 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <div className="text-gray-600 text-lg">Loading profile...</div>
        </div>
      </div>
    );
  }

  // Show UpgradePrompt for inactive users (have credentials but not entitled to SafeTube)
  if (userData.subscriptionStatus === 'inactive') {
    return <UpgradePrompt user={userData} onLogout={handleLogout} />;
  }

  // Also show UpgradePrompt for unknown/invalid status (safety net)
  const validStatuses = ['active', 'trial', 'lifetime'];
  if (!validStatuses.includes(userData.subscriptionStatus) && !userData.isTrialExpired) {
    return <UpgradePrompt user={userData} onLogout={handleLogout} />;
  }

  // Show trial expired screen
  if (userData.isTrialExpired) {
    return (
      <TrialExpiredScreen userData={userData} onLogout={handleLogout} />
    );
  }

  return (
    <div className="min-h-screen bg-brand-cream">
      {/* Header */}
      {/* Embedded on a phone the header would be an empty strip (no top bar,
          tabs live in the bottom nav), so it only shows from md up. */}
      <header className={`bg-white shadow-sm border-b border-gray-200 ${embedded ? 'hidden md:block' : ''}`}>
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          {/* Top Bar — hidden when embedded in the hub dashboard (the shell has one) */}
          {!embedded && (<div className="flex items-center justify-between py-4">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 bg-accent-500 rounded-xl flex items-center justify-center shadow-md">
                <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <div>
                <h1 className="text-xl font-display font-bold text-brand-navy">SafeTube</h1>
                <p className="text-xs text-gray-600">Parent Dashboard</p>
              </div>
            </div>
            <div className="flex items-center space-x-3">
              {/* Safe Family cross-app switcher (desktop) — links to other apps' parent dashboards */}
              <div className="hidden lg:flex items-center mr-1">
                <SafeFamilyParentSwitcher current="safetube" familyCode={userData.familyCode} showLabel={false} tile={36} />
              </div>
              {/* Family Code Badge - Clickable to copy */}
              <button
                onClick={copyFamilyCode}
                className="hidden sm:flex items-center bg-accent-500 hover:bg-accent-600 px-4 py-2 rounded-lg transition group"
                title="Click to copy"
              >
                <span className="text-white/80 text-xs mr-2">Family Code:</span>
                <span className="text-white font-mono font-bold tracking-wider">
                  {userData.familyCode}
                </span>
                {copiedCode ? (
                  <svg className="w-4 h-4 text-white ml-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                ) : (
                  <svg className="w-4 h-4 text-white/60 ml-2 group-hover:text-white transition" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                  </svg>
                )}
              </button>
              {/* Hamburger Menu - Mobile Only */}
              <button
                onClick={() => setShowMobileMenu(!showMobileMenu)}
                className="md:hidden p-2 text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded-lg transition"
                title="Menu"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
            </div>
          </div>)}

          {/* Safe Family cross-app switcher (mobile) — hidden when embedded */}
          {!embedded && (<div className="lg:hidden flex justify-center pb-3 -mt-1">
            <SafeFamilyParentSwitcher current="safetube" familyCode={userData.familyCode} tile={38} />
          </div>)}

          {/* Desktop Tabs — the shared Safe Family sub-nav pattern (same in every app) */}
          <div className="hidden md:block">
            <nav className="flex -mb-px overflow-x-auto [scrollbar-width:none]" aria-label="SafeTube sections">
              <button
                type="button"
                onClick={() => setActiveTab('home')}
                aria-current={activeTab === 'home' ? 'page' : undefined}
                className={subNavTab(activeTab === 'home')}
              >
                <svg className="w-4 h-4" aria-hidden="true" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
                </svg>
                <span>Home</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('content')}
                aria-current={activeTab === 'content' ? 'page' : undefined}
                className={subNavTab(activeTab === 'content')}
              >
                <svg className="w-4 h-4" aria-hidden="true" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                </svg>
                <span>Content</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('requests')}
                aria-current={activeTab === 'requests' ? 'page' : undefined}
                className={subNavTab(activeTab === 'requests')}
              >
                <svg className="w-4 h-4" aria-hidden="true" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                </svg>
                <span>Requests</span>
                {pendingRequestsCount > 0 && (
                  <span className="inline-flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-red-600 px-1.5 text-[11px] font-semibold leading-none text-white">
                    {pendingRequestsCount > 99 ? '99+' : pendingRequestsCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('account')}
                aria-current={activeTab === 'account' ? 'page' : undefined}
                className={subNavTab(activeTab === 'account')}
              >
                <svg className="w-4 h-4" aria-hidden="true" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
                <span>Settings</span>
              </button>
            </nav>
          </div>
        </div>
      </header>

      {/* Mobile Dropdown Menu */}
      {showMobileMenu && (
        <div className="md:hidden fixed inset-0 z-40 bg-black bg-opacity-50" onClick={() => setShowMobileMenu(false)}>
          <div className="absolute top-16 right-4 bg-white rounded-xl shadow-xl py-2 min-w-[200px]" onClick={(e) => e.stopPropagation()}>
            {/* Family Code - Clickable to copy */}
            <button
              onClick={() => {
                copyFamilyCode();
                setShowMobileMenu(false);
              }}
              className="w-full px-4 py-3 border-b border-gray-100 text-left hover:bg-gray-50 transition"
            >
              <p className="text-xs text-gray-500">Family Code (tap to copy)</p>
              <div className="flex items-center justify-between">
                <p className="font-mono font-bold text-accent-600 tracking-wider">{userData.familyCode}</p>
                {copiedCode ? (
                  <svg className="w-4 h-4 text-green-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                ) : (
                  <svg className="w-4 h-4 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                  </svg>
                )}
              </div>
            </button>
            <button
              onClick={() => {
                setActiveTab('account');
                setShowMobileMenu(false);
              }}
              className="w-full px-4 py-3 text-left hover:bg-gray-100 transition flex items-center gap-3 text-gray-700"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
              <span className="font-medium">Settings</span>
            </button>
            <button
              onClick={() => {
                handleLogout();
                setShowMobileMenu(false);
              }}
              className="w-full px-4 py-3 text-left hover:bg-gray-100 transition flex items-center gap-3 text-accent-600"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
              </svg>
              <span className="font-medium">Logout</span>
            </button>
          </div>
        </div>
      )}

      {/* Mobile Bottom Navigation - 4 tabs */}
      <nav className="md:hidden fixed bottom-0 left-0 right-0 bg-white border-t border-gray-200 z-50 safe-area-inset-bottom">
        <div className="grid grid-cols-4">
          {/* Home */}
          <button
            onClick={() => setActiveTab('home')}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-2 transition-all ${
              activeTab === 'home' ? 'bg-accent-50' : ''
            }`}
          >
            <svg className="w-5 h-5 text-gray-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={activeTab === 'home' ? 2.5 : 2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
            </svg>
            <span className={`text-[10px] ${activeTab === 'home' ? 'font-semibold text-accent-600' : 'text-gray-600'}`}>Home</span>
            {activeTab === 'home' && <div className="absolute top-0 left-0 right-0 h-0.5 bg-accent-500"></div>}
          </button>

          {/* Content (merged Add + Library) */}
          <button
            onClick={() => setActiveTab('content')}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-2 transition-all ${
              activeTab === 'content' ? 'bg-accent-50' : ''
            }`}
          >
            <svg className="w-5 h-5 text-gray-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={activeTab === 'content' ? 2.5 : 2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
            </svg>
            <span className={`text-[10px] ${activeTab === 'content' ? 'font-semibold text-accent-600' : 'text-gray-600'}`}>Content</span>
            {activeTab === 'content' && <div className="absolute top-0 left-0 right-0 h-0.5 bg-accent-500"></div>}
          </button>

          {/* Requests (with badge) */}
          <button
            onClick={() => setActiveTab('requests')}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-2 transition-all ${
              activeTab === 'requests' ? 'bg-accent-50' : ''
            }`}
          >
            <div className="relative">
              <svg className="w-5 h-5 text-gray-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={activeTab === 'requests' ? 2.5 : 2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
              </svg>
              {pendingRequestsCount > 0 && (
                <span className="absolute -top-1 -right-1 bg-accent-500 text-white text-[9px] w-4 h-4 flex items-center justify-center rounded-full font-medium">
                  {pendingRequestsCount > 9 ? '9+' : pendingRequestsCount}
                </span>
              )}
            </div>
            <span className={`text-[10px] ${activeTab === 'requests' ? 'font-semibold text-accent-600' : 'text-gray-600'}`}>Requests</span>
            {activeTab === 'requests' && <div className="absolute top-0 left-0 right-0 h-0.5 bg-accent-500"></div>}
          </button>

          {/* Settings (tab key 'account') */}
          <button
            onClick={() => setActiveTab('account')}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-2 transition-all ${
              activeTab === 'account' ? 'bg-accent-50' : ''
            }`}
          >
            <svg className="w-5 h-5 text-gray-700" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={activeTab === 'account' ? 2.5 : 2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={activeTab === 'account' ? 2.5 : 2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            <span className={`text-[10px] ${activeTab === 'account' ? 'font-semibold text-accent-600' : 'text-gray-600'}`}>Settings</span>
            {activeTab === 'account' && <div className="absolute top-0 left-0 right-0 h-0.5 bg-accent-500"></div>}
          </button>
        </div>
      </nav>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 pb-24 md:pb-8">
        {/* HOME TAB - includes kids management and getting started */}
        {activeTab === 'home' && (
          <HomeTab
            userData={userData}
            kidProfiles={kidProfiles}
            userId={userData._id}
            onNavigate={setActiveTab}
            onCopyCode={copyFamilyCode}
            codeCopied={copiedCode}
          />
        )}

        {/* CONTENT TAB - Add and Library combined with sub-tabs */}
        {activeTab === 'content' && (
          <div className="space-y-6">
            {/* Sub-tab toggle */}
            <div className="flex gap-2">
              <button
                onClick={() => setContentSubTab('add')}
                className={`px-4 py-2 rounded-lg font-medium transition ${
                  contentSubTab === 'add'
                    ? 'bg-accent-500 text-white shadow-md'
                    : 'bg-white text-gray-700 border border-gray-200 hover:border-accent-300'
                }`}
              >
                <span className="flex items-center gap-2">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6v6m0 0v6m0-6h6m-6 0H6" />
                  </svg>
                  Add
                </span>
              </button>
              <button
                onClick={() => setContentSubTab('library')}
                className={`px-4 py-2 rounded-lg font-medium transition ${
                  contentSubTab === 'library'
                    ? 'bg-accent-500 text-white shadow-md'
                    : 'bg-white text-gray-700 border border-gray-200 hover:border-accent-300'
                }`}
              >
                <span className="flex items-center gap-2">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                  </svg>
                  Library
                </span>
              </button>
            </div>

            {/* Content sub-tabs content */}
            {contentSubTab === 'add' && (
              <YouTubeSearch
                userId={userData._id}
                kidProfiles={kidProfiles}
                selectedKidId={selectedKidId}
                onSelectKid={setSelectedKidId}
              />
            )}
            {contentSubTab === 'library' && (
              <ContentLibrary
                userId={userData._id}
                kidProfiles={kidProfiles}
                selectedKidId={selectedKidId}
                onSelectKid={setSelectedKidId}
              />
            )}
          </div>
        )}

        {/* REQUESTS TAB */}
        {activeTab === 'requests' && (
          <VideoRequests userId={userData._id} />
        )}

        {/* SETTINGS TAB (key stays 'account'): SafeTube-only kid controls, time limits, setup guide */}
        {activeTab === 'account' && (
          <Settings userData={userData} onLogout={handleLogout} />
        )}
      </main>
    </div>
  );
}

// Home tab component - simple dashboard overview
function HomeTab({ userData, kidProfiles, userId, onNavigate, onCopyCode, codeCopied }) {
  // Own useAuth call — sibling component, AdminDashboard's `token` isn't in scope.
  const { token } = useAuth();
  const [showGettingStarted, setShowGettingStarted] = useState(() => {
    return !kidProfiles || kidProfiles.length === 0;
  });
  const [showFullSetupGuide, setShowFullSetupGuide] = useState(false);

  // Get time limits for kid status display (includes watchedMinutesToday)
  const allTimeLimits = useQuery(
    api.timeLimits.getTimeLimitsForUser,
    userId ? { userId, userToken: token ?? undefined } : 'skip'
  );

  const updateProfile = useMutation(api.kidProfiles.updateKidProfile);

  // Quick toggle pause for a kid
  const handleQuickPause = async (kid) => {
    try {
      await updateProfile({
        profileId: kid._id,
        videoPaused: !kid.videoPaused,
        userToken: token ?? undefined,
      });
    } catch (err) {
      console.error('Failed to toggle pause:', err);
    }
  };

  return (
    <div className="space-y-6">
      {/* A kid's device couldn't play videos: tell the parent the right fix */}
      <PlaybackAlertBanner token={token} />

      {/* Header with Welcome and Family Code */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            Welcome, {userData.name || 'Parent'}!
          </h1>
          <p className="text-gray-600 text-sm">
            Your command center for managing kids' YouTube access
          </p>
        </div>
        {/* The hub dashboard's header already shows the family code. */}
        {!isEmbedded() && (<div className="text-right">
          <button
            onClick={onCopyCode}
            className="bg-accent-500 hover:bg-accent-600 px-4 py-2 rounded-xl transition flex items-center gap-2 shadow-md"
          >
            <span className="text-lg font-mono font-bold text-white tracking-wider">
              {userData.familyCode}
            </span>
            {codeCopied ? (
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            ) : (
              <svg className="w-5 h-5 text-white/80" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
              </svg>
            )}
          </button>
          <p className="text-xs text-gray-500 mt-1">Kids enter this at getsafefamily.com/play</p>
        </div>)}
      </div>

      {/* Kids Quick Status */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Your Kids</h2>
            <p className="text-sm text-gray-500">
              {isEmbedded() ? 'Time left today. Pause a child in Family.' : 'Toggle switch pauses or enables video access instantly'}
            </p>
          </div>
          <button
            onClick={() => onNavigate('account')}
            className="text-accent-600 hover:text-accent-700 text-sm font-medium flex items-center gap-1"
          >
            Manage
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </button>
        </div>

        {!kidProfiles || kidProfiles.length === 0 ? (
          <div className="p-8 text-center">
            <div className="w-16 h-16 mx-auto mb-4 bg-accent-100 rounded-full flex items-center justify-center">
              <svg className="w-8 h-8 text-accent-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
            </div>
            <h3 className="text-lg font-semibold text-gray-900 mb-2">No kids yet</h3>
            <p className="text-gray-500 text-sm mb-4">
              {isEmbedded() ? 'Add your children once in Family and they show up here.' : 'Add a profile for each child to get started'}
            </p>
            <button
              onClick={() => (isEmbedded() ? topNavigate('/dashboard/family') : onNavigate('account'))}
              className="min-h-[44px] bg-accent-500 hover:bg-accent-600 text-white px-6 py-2 rounded-lg font-medium transition shadow-md"
            >
              {isEmbedded() ? 'Open Family' : 'Add Kids in Settings'}
            </button>
          </div>
        ) : (
          <div className="p-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {kidProfiles.map((kid) => {
                const timeLimitData = allTimeLimits?.find(t => t.kidProfileId === kid._id);
                const dailyLimit = timeLimitData?.limit?.dailyLimitMinutes || 0;
                const watchedToday = timeLimitData?.watchedMinutesToday || 0;
                const remainingMinutes = dailyLimit > 0 ? Math.max(0, dailyLimit - watchedToday) : null;
                const isLimitReached = dailyLimit > 0 && remainingMinutes === 0;

                const colorClass = {
                  red: 'bg-accent-500',
                  orange: 'bg-orange-500',
                  yellow: 'bg-yellow-500',
                  green: 'bg-green-500',
                  blue: 'bg-blue-500',
                  purple: 'bg-purple-500',
                  pink: 'bg-pink-500',
                }[kid.color] || 'bg-accent-500';

                return (
                  <div
                    key={kid._id}
                    className={`flex items-center gap-3 p-3 rounded-xl border ${
                      kid.videoPaused ? 'bg-accent-50 border-accent-200' : isLimitReached ? 'bg-orange-50 border-orange-200' : 'bg-gray-50 border-gray-200'
                    }`}
                  >
                    {/* Avatar */}
                    <div className={`w-10 h-10 rounded-full flex items-center justify-center text-white font-bold ${colorClass}`}>
                      {kid.name.charAt(0).toUpperCase()}
                    </div>

                    {/* Name & Time Remaining */}
                    <div className="flex-1 min-w-0">
                      <h3 className="font-medium text-gray-900 truncate">{kid.name}</h3>
                      <div className="flex items-center gap-1 text-xs">
                        <svg className={`w-3.5 h-3.5 flex-shrink-0 ${isLimitReached ? 'text-orange-500' : 'text-gray-400'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                        </svg>
                        {dailyLimit > 0 ? (
                          <span className={isLimitReached ? 'text-orange-600 font-medium' : 'text-gray-500'}>
                            {isLimitReached ? (
                              'Limit reached'
                            ) : (
                              <>
                                <span className="font-medium text-green-600">
                                  {remainingMinutes >= 60
                                    ? `${Math.floor(remainingMinutes / 60)}h ${remainingMinutes % 60}m`
                                    : `${remainingMinutes}m`}
                                </span>
                                {' left'}
                              </>
                            )}
                          </span>
                        ) : (
                          <span className="text-gray-400">Unlimited</span>
                        )}
                      </div>
                    </div>

                    {/* Quick Pause Toggle - iOS style switch. Embedded, pause is
                        the Family tab's (the hub would undo a SafeTube-only one). */}
                    {isEmbedded() ? (
                      kid.videoPaused && (
                        <span className="flex-shrink-0 rounded-full bg-accent-100 px-2.5 py-1 text-xs font-semibold text-accent-700">Paused</span>
                      )
                    ) : (<button
                      onClick={() => handleQuickPause(kid)}
                      className={`relative flex-shrink-0 w-14 h-8 rounded-full transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-offset-2 ${
                        kid.videoPaused
                          ? 'bg-gray-300 focus:ring-gray-400'
                          : 'bg-green-500 focus:ring-green-500'
                      }`}
                      title={kid.videoPaused ? 'Video paused - tap to enable' : 'Video enabled - tap to pause'}
                      aria-label={kid.videoPaused ? 'Enable video access' : 'Disable video access'}
                    >
                      <span
                        className={`absolute top-1 left-1 w-6 h-6 bg-white rounded-full shadow-md transition-transform duration-200 flex items-center justify-center ${
                          kid.videoPaused ? 'translate-x-0' : 'translate-x-6'
                        }`}
                      >
                        {kid.videoPaused ? (
                          <svg className="w-3.5 h-3.5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                          </svg>
                        ) : (
                          <svg className="w-3.5 h-3.5 text-green-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                          </svg>
                        )}
                      </span>
                    </button>)}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Quick Actions */}
      <div className="grid grid-cols-2 gap-4">
        <button
          onClick={() => onNavigate('content')}
          className="bg-white hover:bg-gray-50 rounded-xl p-4 text-left transition shadow-sm border border-gray-100 hover:shadow-md hover:border-accent-200"
        >
          <div className="w-10 h-10 bg-accent-100 rounded-lg flex items-center justify-center mb-2">
            <svg className="w-5 h-5 text-accent-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6v6m0 0v6m0-6h6m-6 0H6" />
            </svg>
          </div>
          <h3 className="font-semibold text-gray-900 text-sm">Add Content</h3>
          <p className="text-gray-500 text-xs mt-0.5">Search & add videos</p>
        </button>
        <button
          onClick={() => onNavigate('requests')}
          className="bg-white hover:bg-gray-50 rounded-xl p-4 text-left transition shadow-sm border border-gray-100 hover:shadow-md hover:border-accent-200"
        >
          <div className="w-10 h-10 bg-accent-100 rounded-lg flex items-center justify-center mb-2">
            <svg className="w-5 h-5 text-accent-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
            </svg>
          </div>
          <h3 className="font-semibold text-gray-900 text-sm">View Requests</h3>
          <p className="text-gray-500 text-xs mt-0.5">Approve or deny</p>
        </button>
      </div>

      {/* Getting Started (collapsible) */}
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
        <button
          onClick={() => setShowGettingStarted(!showGettingStarted)}
          className="w-full px-6 py-4 flex items-center justify-between hover:bg-gray-50 transition"
        >
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 bg-green-100 rounded-lg flex items-center justify-center">
              <svg className="w-4 h-4 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
              </svg>
            </div>
            <h2 className="text-lg font-semibold text-gray-900">Getting Started</h2>
          </div>
          <svg className={`w-5 h-5 text-gray-400 transition-transform ${showGettingStarted ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
        {showGettingStarted && (
          <div className="px-6 pb-6">
            <ol className="space-y-3 text-gray-600 text-sm">
              <li className="flex gap-3">
                <span className="flex-shrink-0 w-6 h-6 bg-accent-500 rounded-full flex items-center justify-center text-white text-xs font-medium">1</span>
                <span>Add your kids once in <button onClick={() => topNavigate('/dashboard/family')} className="text-accent-600 hover:underline font-medium">Family</button> (every app uses the same profiles)</span>
              </li>
              <li className="flex gap-3">
                <span className="flex-shrink-0 w-6 h-6 bg-accent-500 rounded-full flex items-center justify-center text-white text-xs font-medium">2</span>
                <span>Go to Content tab and search for YouTube channels/videos to approve</span>
              </li>
              <li className="flex gap-3">
                <span className="flex-shrink-0 w-6 h-6 bg-accent-500 rounded-full flex items-center justify-center text-white text-xs font-medium">3</span>
                <span>Share your family code <strong className="font-mono text-accent-600">{userData.familyCode}</strong> with your kids</span>
              </li>
              <li className="flex gap-3">
                <span className="flex-shrink-0 w-6 h-6 bg-accent-500 rounded-full flex items-center justify-center text-white text-xs font-medium">4</span>
                <span>Kids visit <a href="https://getsafefamily.com/play" target="_top" className="text-accent-600 hover:underline font-medium">getsafefamily.com/play</a>, enter the code and tap Videos</span>
              </li>
            </ol>
            <button
              onClick={() => setShowFullSetupGuide(true)}
              className="mt-4 text-sm text-accent-600 hover:text-accent-700 font-medium flex items-center gap-1"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              Full setup guide, including how to lock down their device
            </button>
          </div>
        )}
      </div>

      {/* Full Setup Guide Modal */}
      {showFullSetupGuide && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4 overflow-y-auto" onClick={() => setShowFullSetupGuide(false)}>
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="sticky top-0 bg-white border-b border-gray-200 px-6 py-4 flex items-center justify-between">
              <h2 className="text-xl font-bold text-gray-900">Full Setup Guide</h2>
              <button
                onClick={() => setShowFullSetupGuide(false)}
                className="p-2 hover:bg-gray-100 rounded-lg transition"
              >
                <svg className="w-5 h-5 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="p-6">
              <GettingStarted userData={userData} onNavigate={(tab) => {
                setShowFullSetupGuide(false);
                onNavigate(tab);
              }} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// Trial expired screen with promo code option
function TrialExpiredScreen({ userData, onLogout }) {
  const [showPromoInput, setShowPromoInput] = useState(false);
  const [promoCode, setPromoCode] = useState('');
  const [promoError, setPromoError] = useState('');
  const [isApplying, setIsApplying] = useState(false);

  const syncUser = useMutation(api.users.syncUser);
  const { token } = useAuth();

  // Valid promo codes (checked client-side for instant feedback)
  const validPromoCodes = ['DAWSFRIEND', 'DEWITT'];

  const handleApplyPromo = async () => {
    if (!promoCode.trim()) return;

    // Client-side validation for instant feedback
    if (!validPromoCodes.includes(promoCode.trim().toUpperCase())) {
      setPromoError('Invalid promo code');
      return;
    }

    setIsApplying(true);
    setPromoError('');

    try {
      // Use syncUser with promo code to upgrade to lifetime
      await syncUser({
        userToken: token ?? undefined,
        name: userData.name,
        promoCode: promoCode.trim(),
      });

      // Reload the page to refresh user data
      window.location.reload();
    } catch (err) {
      setPromoError('Something went wrong. Please try again.');
    } finally {
      setIsApplying(false);
    }
  };

  return (
    <div className="min-h-screen bg-brand-cream flex items-center justify-center p-6">
      <div className="max-w-md w-full bg-white rounded-2xl shadow-xl p-8 text-center">
        <div className="w-20 h-20 bg-orange-100 rounded-full flex items-center justify-center mx-auto mb-6">
          <svg className="w-10 h-10 text-orange-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
        </div>

        <h1 className="text-2xl font-bold text-gray-900 mb-2">Your Free Trial Has Ended</h1>
        <p className="text-gray-600 mb-6">
          Your 7-day free trial has expired. Subscribe to continue using SafeTube and keep your kids safe on YouTube.
        </p>

        <div className="bg-accent-50 border border-accent-200 rounded-xl p-4 mb-6">
          <p className="text-accent-700 font-medium">Your kids can no longer access their approved content</p>
        </div>

        <div className="space-y-3">
          {/* Subscribing is on the hub (one plan, Safe Family). */}
          <button
            type="button"
            onClick={() => topNavigate('https://getsafefamily.com/signup')}
            className="w-full bg-accent-500 hover:bg-accent-600 text-white py-3 rounded-xl font-semibold transition shadow-md"
          >
            Subscribe to Safe Family
          </button>
          <p className="text-xs text-gray-500">$4.99/month for SafeTunes, SafeTube and SafeStudy. Cancel anytime.</p>

          {!isEmbedded() && (<button
            onClick={onLogout}
            className="w-full text-gray-500 hover:text-gray-700 py-2 transition"
          >
            Log Out
          </button>)}
        </div>

        {/* Promo code section - subtle link */}
        <div className="mt-6 pt-6 border-t border-gray-100">
          {!showPromoInput ? (
            <button
              onClick={() => setShowPromoInput(true)}
              className="text-gray-400 hover:text-gray-600 text-sm transition"
            >
              Have a promo code?
            </button>
          ) : (
            <div className="space-y-3">
              <div className="flex gap-2">
                <input
                  type="text"
                  value={promoCode}
                  onChange={(e) => {
                    setPromoCode(e.target.value.toUpperCase());
                    setPromoError('');
                  }}
                  placeholder="Enter code"
                  className="flex-1 px-4 py-2 border border-gray-200 rounded-lg text-center font-mono uppercase focus:outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-100"
                  autoFocus
                />
                <button
                  onClick={handleApplyPromo}
                  disabled={isApplying || !promoCode.trim()}
                  className="px-4 py-2 bg-accent-500 hover:bg-accent-600 disabled:bg-gray-300 text-white rounded-lg font-medium transition"
                >
                  {isApplying ? '...' : 'Apply'}
                </button>
              </div>
              {promoError && (
                <p className="text-accent-500 text-sm">{promoError}</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

