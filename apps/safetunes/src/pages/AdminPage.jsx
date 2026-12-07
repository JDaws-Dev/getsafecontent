import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { useAuth } from '../contexts/AuthContext';
import AdminDashboard from '../components/admin/AdminDashboard';
import UpgradePrompt from '../components/UpgradePrompt';

function AdminPage() {
  const { user: centralUser, isAuthenticated, isLoading: isPending, logout, token } = useAuth();
  const navigate = useNavigate();
  const logAccessDenied = useMutation(api.subscriptionEvents.logAccessDenied);
  const ensureUser = useMutation(api.userSync.ensureSafeTunesUser);
  const updateUser = useMutation(api.users.updateUser);
  const markedSetupRef = useRef(false);
  // Track if we should redirect - gives session time to settle after login
  const [sessionChecked, setSessionChecked] = useState(false);
  const sessionCheckTimerRef = useRef(null);
  // Track whether we've already attempted to provision the local user
  const [provisionAttempted, setProvisionAttempted] = useState(false);

  // Get local SafeTunes user data by email (kid profiles, family code, etc.)
  // The subscription status and entitlements come from centralUser (JWT auth)
  const localUser = useQuery(
    api.userSync.getSafeTunesUserByEmail,
    centralUser?.email ? { email: centralUser.email, userToken: token ?? undefined } : "skip"
  );

  // If the user is authenticated via JWT but has no local SafeTunes user record,
  // auto-provision one so they aren't stuck on "Loading..." forever.
  useEffect(() => {
    if (
      !isPending &&
      isAuthenticated &&
      centralUser?.email &&
      localUser === null &&
      !provisionAttempted
    ) {
      console.log('[AdminPage] Local user not found for', centralUser.email, '- auto-provisioning...');
      setProvisionAttempted(true);
      ensureUser({
        email: centralUser.email,
        name: centralUser.name || centralUser.email.split('@')[0],
        userToken: token ?? undefined,
      }).then((result) => {
        console.log('[AdminPage] Auto-provisioned local user:', result);
      }).catch((err) => {
        console.error('[AdminPage] Failed to auto-provision local user:', err);
      });
    }
  }, [isPending, isAuthenticated, centralUser, localUser, provisionAttempted, ensureUser]);

  // Combine central auth data with local user data
  const currentUser = localUser ? {
    ...localUser,
    // Override subscription status from central auth (source of truth)
    subscriptionStatus: centralUser?.subscriptionStatus || localUser.subscriptionStatus,
    entitledApps: centralUser?.entitledApps || [],
  } : null;

  // Wait for session to settle before allowing redirects
  // This prevents race conditions after login where session might not be immediately available
  useEffect(() => {
    if (isPending) {
      // Still loading, don't do anything yet
      return;
    }

    // If we're authenticated, mark as checked immediately
    if (isAuthenticated && currentUser) {
      setSessionChecked(true);
      if (sessionCheckTimerRef.current) {
        clearTimeout(sessionCheckTimerRef.current);
        sessionCheckTimerRef.current = null;
      }
      return;
    }

    // No session yet - wait a moment before redirecting (session might still be settling)
    if (!sessionChecked && !sessionCheckTimerRef.current) {
      console.log('[AdminPage] Session not found, waiting 1.5s before redirect...');
      sessionCheckTimerRef.current = setTimeout(() => {
        console.log('[AdminPage] Session still not found after wait, redirecting to login');
        setSessionChecked(true);
      }, 1500);
    }

    return () => {
      if (sessionCheckTimerRef.current) {
        clearTimeout(sessionCheckTimerRef.current);
      }
    };
  }, [isAuthenticated, currentUser, isPending, sessionChecked]);

  useEffect(() => {
    // Don't redirect while session is loading or hasn't been checked
    if (isPending || !sessionChecked) {
      return;
    }

    // If not logged in, redirect to login page
    if (!isAuthenticated || !currentUser) {
      navigate('/login');
      return;
    }

    // Note: 'inactive' status users are handled in the render below, not redirected
    // They have valid credentials but aren't entitled to SafeTunes

    // Kids are added once, on the main site's Family page, and copied in
    // here. SafeTunes' own setup screen asked for them again and made
    // duplicates (Dec 2026), so new parents skip it: mark setup done, stay.
    if (currentUser && !currentUser.onboardingCompleted && !markedSetupRef.current && token) {
      markedSetupRef.current = true;
      updateUser({ userToken: token, userId: currentUser._id, onboardingCompleted: true })
        .catch((e) => console.error('Could not mark setup done:', e));
    }

    // Check subscription status - only redirect for expired/cancelled, not inactive
    if (currentUser && currentUser.email) {
      // For trial users, check if trial has expired
      if (currentUser.subscriptionStatus === 'trial') {
        const trialEndDate = (currentUser.createdAt || Date.now()) + (7 * 24 * 60 * 60 * 1000);
        if (Date.now() > trialEndDate) {
          logAccessDenied({
            userToken: token ?? undefined,
            email: currentUser.email,
            reason: 'Trial expired',
            subscriptionStatus: 'trial',
          });
          navigate('/upgrade?trial_expired=true');
          return;
        }
      }

      // Block users with cancelled or past_due status - redirect to upgrade
      // Note: 'inactive' users stay here and see UpgradePrompt component
      const needsUpgradeStatuses = ['cancelled', 'canceled', 'past_due', 'expired'];
      if (needsUpgradeStatuses.includes(currentUser.subscriptionStatus)) {
        logAccessDenied({
          userToken: token ?? undefined,
          email: currentUser.email,
          reason: `Subscription status: ${currentUser.subscriptionStatus}`,
          subscriptionStatus: currentUser.subscriptionStatus,
        });
        navigate('/upgrade?subscription_required=true');
        return;
      }
    }
  }, [isAuthenticated, currentUser, isPending, sessionChecked, navigate, logAccessDenied, token, updateUser]);

  // Show loading while checking auth (either still pending or waiting for session to settle)
  if (isPending || !sessionChecked || !isAuthenticated || !currentUser) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center">
          <div className="w-12 h-12 border-4 border-accent-200 border-t-accent-600 rounded-full animate-spin mx-auto mb-4"></div>
          <p className="text-gray-600">Loading...</p>
        </div>
      </div>
    );
  }

  const handleLogout = () => {
    logout();
    // In native app, go to app landing page; on web, go to login
    const isNativeApp = /SafeTunesApp/.test(navigator.userAgent) || window.isInSafeTunesApp;
    navigate(isNativeApp ? '/app' : '/login');
  };

  // Show UpgradePrompt for inactive users (have credentials but not entitled to SafeTunes)
  if (currentUser.subscriptionStatus === 'inactive') {
    return <UpgradePrompt user={currentUser} onLogout={handleLogout} />;
  }

  // Also show for unknown/missing status (safety net)
  const validStatuses = ['active', 'trial', 'lifetime'];
  if (!validStatuses.includes(currentUser.subscriptionStatus)) {
    return <UpgradePrompt user={currentUser} onLogout={handleLogout} />;
  }

  return (
    <div className="min-h-screen bg-gray-50 overflow-x-hidden">
      <AdminDashboard user={currentUser} onLogout={handleLogout} />
    </div>
  );
}

export default AdminPage;
