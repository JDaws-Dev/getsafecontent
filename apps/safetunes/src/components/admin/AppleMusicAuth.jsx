import { useState, useEffect } from 'react';
import { useMutation } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import musicKitService from '../../config/musickit';
import { useToast } from '../../contexts/ToastContext';
import { useAuth } from '../../contexts/AuthContext';
import { useKidAppleMusicConnect, KidPinPrompt } from '../../hooks/useKidAppleMusicConnect';

// Apple Music authorization is per-browser, so the kid's device has to be
// connected too — but ALWAYS with the parent's Apple ID. A child Apple ID
// generally can't authorize a third-party music app, and the parent is the one
// holding the subscription. `audience="kid"` swaps in copy that says so; the
// old wording ("sign in with your Apple Music account") read, to a parent
// standing at their kid's laptop, as an instruction to use the kid's account.
function AppleMusicAuth({ user, showOnlyWhenDisconnected = false, audience = 'parent' }) {
  const isKidScreen = audience === 'kid';
  const { showToast } = useToast();
  const updateUser = useMutation(api.users.updateUser);
  const clearForFamily = useMutation(api.appleMusicConnection.clearForFamily);
  const { token } = useAuth();
  // Kid screen: borrow the parent's sign-in instead of Apple's popup.
  const kidConnect = useKidAppleMusicConnect({
    onConnected: () => setIsAuthorized(musicKitService.checkAuthorization()),
  });
  const [isAuthorized, setIsAuthorized] = useState(false);
  const [isMusicKitReady, setIsMusicKitReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [userInfo, setUserInfo] = useState(null);

  useEffect(() => {
    checkMusicKitStatus();
  }, []);

  const checkMusicKitStatus = async () => {
    try {
      await musicKitService.initialize();
      setIsMusicKitReady(true);
      const authorized = musicKitService.checkAuthorization();
      setIsAuthorized(authorized);

      // If authorized, try to get user info
      if (authorized) {
        await fetchUserInfo();
      }
    } catch (err) {
      console.error('Failed to initialize MusicKit:', err);
      setIsMusicKitReady(false);
    } finally {
      setLoading(false);
    }
  };

  const fetchUserInfo = async () => {
    try {
      const music = musicKitService.music;
      if (music && music.isAuthorized) {
        // MusicKit v3 doesn't directly expose email, but we can show subscription status
        const storefront = music.storefrontId || 'us';
        setUserInfo({
          storefront: storefront,
          isSubscriber: music.isAuthorized, // If authorized, they have a subscription
        });
      }
    } catch (err) {
      console.error('Failed to fetch user info:', err);
    }
  };

  const handleAuthorize = async () => {
    if (isKidScreen) {
      try {
        await kidConnect.connect();
      } catch (err) {
        showToast(err.userMessage || 'Could not turn on Apple Music. Please try again.', 'error');
      }
      return;
    }
    try {
      console.log('=== AUTHORIZATION STARTED ===');
      console.log('MusicKit instance:', musicKitService.music);
      console.log('Is initialized:', musicKitService.isInitialized);

      const token = await musicKitService.authorize();
      console.log('Authorization successful! Token:', token);

      setIsAuthorized(true);

      // Fetch user info after authorization
      await fetchUserInfo();

      // Save to database if user is logged in
      if (user) {
        await updateUser({
          userToken: token ?? undefined,
          userId: user._id,
          appleMusicAuthorized: true,
          appleMusicAuthDate: Date.now(),
        });
      }
    } catch (err) {
      console.error('=== AUTHORIZATION FAILED ===');
      console.error('Error object:', err);
      console.error('Error message:', err.message);
      console.error('Error code:', err.code);
      console.error('Error name:', err.name);
      console.error('Error stack:', err.stack);

      // More specific error messages
      let errorMessage = 'Failed to authorize with Apple Music.';
      if (err.userMessage) {
        errorMessage = err.userMessage;
      } else if (err.message) {
        if (err.message.includes('popup') || err.message.includes('blocked')) {
          errorMessage = 'Popup was blocked. Please allow popups for this site in your browser settings and try again.';
        } else if (err.message.includes('subscription')) {
          errorMessage = 'You need an active Apple Music subscription to use this feature.';
        } else if (err.message.includes('USER_CANCELLED')) {
          errorMessage = 'Authorization was cancelled. Please try again and complete the sign-in process.';
        } else {
          errorMessage = `Authorization failed: ${err.message}`;
        }
      }

      showToast(errorMessage, 'error');
    }
  };

  const handleUnauthorize = async () => {
    const confirmText = isKidScreen
      ? 'Are you sure you want to sign out of Apple Music?'
      : "Sign out of Apple Music? Your kids' devices use your Apple Music, so they'll stop playing until you connect again.";
    if (!window.confirm(confirmText)) {
      return;
    }

    try {
      if (isKidScreen) {
        // Borrowed from the parent: forget it here only.
        musicKitService.forgetOnThisDevice();
        setIsAuthorized(false);
        return;
      }
      const wasSomeoneElse = musicKitService.isSignedInAsSomeoneElse();
      await musicKitService.unauthorize();
      setIsAuthorized(false);

      // Stop lending this sign-in to the kids' devices.
      if (!wasSomeoneElse && token) {
        await clearForFamily({ userToken: token }).catch((err) =>
          console.warn('[AppleMusic] Could not clear shared sign-in:', err?.message ?? err)
        );
      }

      // Update database if user is logged in
      if (user) {
        await updateUser({
          userToken: token ?? undefined,
          userId: user._id,
          appleMusicAuthorized: false,
        });
      }
    } catch (err) {
      console.error('Unauthorization failed:', err);
      showToast('Failed to sign out. Please try again.', 'error');
    }
  };

  if (loading) {
    return (
      <div className="bg-white rounded-lg shadow p-4">
        <div className="flex items-center text-gray-600">
          <svg className="animate-spin h-5 w-5 mr-2" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
          Checking Apple Music status...
        </div>
      </div>
    );
  }

  if (!isMusicKitReady && audience === 'kid') {
    // Kids never see setup steps (Apple tokens, .env files). This shows when
    // Apple Music failed to load: an expired token, or a blocked network.
    return (
      <div className="bg-white border border-gray-200 rounded-2xl p-5 flex items-start gap-3">
        <svg className="w-7 h-7 text-accent-600 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M18 3a1 1 0 00-1.196-.98l-10 2A1 1 0 006 5v9.114A4.369 4.369 0 005 14c-1.657 0-3 .895-3 2s1.343 2 3 2 3-.895 3-2V7.82l8-1.6v5.894A4.37 4.37 0 0015 12c-1.657 0-3 .895-3 2s1.343 2 3 2 3-.895 3-2V3z" />
        </svg>
        <div>
          <h3 className="font-semibold text-gray-900">Music can&apos;t play right now</h3>
          <p className="text-sm text-gray-600 mt-1">Try again in a little while. If it keeps happening, tell a parent.</p>
        </div>
      </div>
    );
  }

  if (!isMusicKitReady) {
    return (
      <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4">
        <div className="flex items-start">
          <svg className="w-6 h-6 text-yellow-600 mr-3 flex-shrink-0" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
          </svg>
          <div>
            <h3 className="font-semibold text-yellow-900 mb-1">MusicKit Not Configured</h3>
            <p className="text-sm text-yellow-800 mb-2">
              To enable Apple Music search and playback, you need to configure MusicKit.
            </p>
            <div className="text-sm text-yellow-800 space-y-1">
              <p><strong>Steps:</strong></p>
              <ol className="list-decimal list-inside space-y-1 ml-2">
                <li>Get an Apple Developer account ($99/year)</li>
                <li>Create a MusicKit identifier and token</li>
                <li>Add <code className="bg-yellow-100 px-1 rounded">VITE_MUSICKIT_DEVELOPER_TOKEN</code> to your .env file</li>
                <li>Restart the dev server</li>
              </ol>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!isAuthorized) {
    return (
      <div className="bg-white border border-gray-200 rounded-2xl p-6">
        <div className="flex items-start">
          <div className="flex-shrink-0">
            <svg className="w-12 h-12 text-accent-600" fill="currentColor" viewBox="0 0 20 20">
              <path d="M18 3a1 1 0 00-1.196-.98l-10 2A1 1 0 006 5v9.114A4.369 4.369 0 005 14c-1.657 0-3 .895-3 2s1.343 2 3 2 3-.895 3-2V7.82l8-1.6v5.894A4.37 4.37 0 0015 12c-1.657 0-3 .895-3 2s1.343 2 3 2 3-.895 3-2V3z" />
            </svg>
          </div>
          <div className="ml-4 flex-1">
            <h3 className="text-lg font-display font-bold text-brand-navy mb-2">
              {isKidScreen ? 'Turn on Apple Music' : 'Connect to Apple Music'}
            </h3>
            <p className="text-gray-600 mb-4">
              {isKidScreen ? (
                <>
                  This uses your parent&apos;s Apple Music. Once a parent has connected
                  Apple Music in SafeTunes on their own phone or computer, tap the button.
                  You might need your PIN.
                </>
              ) : (
                <>
                  Sign in with your Apple Music account to search for albums and preview content.
                  You need an active Apple Music subscription.
                </>
              )}
            </p>
            <button
              onClick={handleAuthorize}
              className="bg-accent-500 hover:bg-accent-600 text-white px-6 py-2 rounded-xl font-semibold transition shadow-lg"
            >
              {isKidScreen ? 'Turn on Apple Music' : 'Sign in with Apple Music'}
            </button>
          </div>
        </div>
        {isKidScreen && <KidPinPrompt {...kidConnect.pinPrompt} />}
      </div>
    );
  }

  // If showOnlyWhenDisconnected is true and user IS authorized, don't show anything
  if (showOnlyWhenDisconnected && isAuthorized) {
    return null;
  }

  return (
    <div className="bg-green-50 border border-green-200 rounded-lg p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center flex-1">
          <svg className="w-6 h-6 text-green-600 mr-3" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
          </svg>
          <div className="flex-1">
            <p className="font-semibold text-green-900">Connected to Apple Music</p>
            <div className="text-sm text-green-700 space-y-0.5">
              <p>You can now search and preview albums</p>
              {userInfo && (
                <p className="flex items-center gap-2">
                  <span className="font-medium">Region:</span>
                  <span className="uppercase">{userInfo.storefront}</span>
                  {user?.appleMusicAuthDate && (
                    <>
                      <span className="text-green-600">•</span>
                      <span>Connected {new Date(user.appleMusicAuthDate).toLocaleDateString()}</span>
                    </>
                  )}
                </p>
              )}
            </div>
          </div>
        </div>
        <button
          onClick={handleUnauthorize}
          className="text-sm text-green-700 hover:text-green-900 font-medium ml-4 flex-shrink-0"
        >
          Sign Out
        </button>
      </div>
    </div>
  );
}

export default AppleMusicAuth;
