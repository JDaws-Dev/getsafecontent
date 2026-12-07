import { isEmbedded, redirectKidToHubPlay } from '../lib/embed';
import { tellKidDoorBadCode } from '../lib/kidDoor';
import { useState, useEffect } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useQuery, useMutation, useAction } from 'convex/react';
import { api } from '../../convex/_generated/api';

// Components
import ProfileSelector from '../components/kid/ProfileSelector';
import KidHome from '../components/kid/KidHome';
import VideoPlayer from '../components/kid/VideoPlayer';
import SafeFamilySwitcher from '../components/SafeFamilySwitcher';

// This device's last-picked kid, so relaunching the kid door doesn't ask for
// the name and PIN again. "Switch kid" and the door's "Not you?" clear it.
const REMEMBERED_KID_KEY = 'safetube_kid';
// Kid sessions are signed for 24h; stop reusing one a little before that.
const KID_SESSION_REUSE_MS = 23 * 60 * 60 * 1000;

function readRememberedKid() {
  try {
    const v = JSON.parse(localStorage.getItem(REMEMBERED_KID_KEY) || 'null');
    return v && typeof v.fc === 'string' && typeof v.pid === 'string' ? v : null;
  } catch {
    return null;
  }
}

function saveRememberedKid(fc, profile, session) {
  if (!fc || !profile?._id) return;
  try {
    localStorage.setItem(
      REMEMBERED_KID_KEY,
      JSON.stringify({ fc, pid: profile._id, session: session || null, at: Date.now() })
    );
  } catch { /* storage blocked: the kid just picks again next time */ }
}

function forgetRememberedKid() {
  try { localStorage.removeItem(REMEMBERED_KID_KEY); } catch { /* ignore */ }
}

export default function KidPlayer() {
  const { familyCode: urlFamilyCode } = useParams();
  // One kid front door: opened directly under the hub, hand off to /play/tube
  // (the code rides along); inside the hub's kid tabs, hide our own switcher.
  const embedded = isEmbedded();
  useEffect(() => {
    const fc = urlFamilyCode || new URLSearchParams(window.location.search).get('fc');
    redirectKidToHubPlay(fc);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const navigate = useNavigate();

  // State
  const [familyCode, setFamilyCode] = useState(urlFamilyCode || '');

  // Kid-door lock (Dec 2026): this device belongs to the first family code the
  // kid door saw. Another family's code goes back to the door, which asks for
  // that family's parent password (sites/marketing/src/app/play).
  useEffect(() => {
    const c = String(familyCode || '').trim().toUpperCase();
    if (c.length !== 6) return;
    let lock = null;
    try { lock = localStorage.getItem('safefamily_door_lock'); } catch { /* ignore */ }
    if (lock && lock.length === 6 && lock !== c) {
      try { window.top.location.href = `/play?fc=${encodeURIComponent(c)}`; } catch { window.location.href = `/play?fc=${encodeURIComponent(c)}`; }
    }
  }, [familyCode]);
  const [codeInput, setCodeInput] = useState('');
  const [selectedProfile, setSelectedProfile] = useState(null);
  // Short-lived proof that this device signed in as selectedProfile (PIN or
  // kid pass). Kept in memory only, like the selected profile itself.
  const [kidSession, setKidSession] = useState(null);
  const [playingVideo, setPlayingVideo] = useState(null);
  const [playContext, setPlayContext] = useState(null); // { shortsList, isFromChannel }
  const [error, setError] = useState('');
  const [showTimeLimitModal, setShowTimeLimitModal] = useState(false);
  const [timeLimitInfo, setTimeLimitInfo] = useState(null);

  // Get user by family code
  const user = useQuery(
    api.users.getUserByFamilyCode,
    familyCode ? { familyCode } : 'skip'
  );

  // Get kid profiles for this family
  const kidProfilesData = useQuery(
    api.kidProfiles.getKidProfilesByFamilyCode,
    familyCode ? { familyCode } : 'skip'
  );

  // Pull the hub's universal settings (PIN, paused, requests) onto the local
  // profiles as soon as the family code is known, so a switch flipped on
  // getsafefamily.com is live before the kid picks a profile. Once per code,
  // fire-and-forget — the picker renders from Convex either way.
  const pullFamilySync = useAction(api.familySync.pull);
  useEffect(() => {
    if (!familyCode) return;
    pullFamilySync({ familyCode }).catch(() => {
      /* hub unreachable — last-known settings still apply */
    });
  }, [familyCode, pullFamilySync]);

  // Extract profiles and trial status
  const kidProfiles = kidProfilesData?.profiles;
  const isTrialExpired = kidProfilesData?.isTrialExpired;

  // Keep selected profile in sync with latest Convex data
  // This ensures changes made by parent (like requestsEnabled) are reflected immediately
  const currentProfile = selectedProfile
    ? kidProfiles?.find(p => p._id === selectedProfile._id) || selectedProfile
    : null;

  // Get playable content for selected profile
  const content = useQuery(
    api.videos.getPlayableContent,
    selectedProfile?._id ? { kidProfileId: selectedProfile._id } : 'skip'
  );

  // Check if kid can watch (time limits)
  const canWatchStatus = useQuery(
    api.timeLimits.canWatch,
    selectedProfile?._id ? { kidProfileId: selectedProfile._id } : 'skip'
  );

  const redeemKidPass = useMutation(api.kidPass.redeemKidPass);

  // Keep the FAMILY-WIDE daily limit up to date while a kid is using the app.
  //
  // This reports the minutes SafeTube has seen to Marketing Central and pulls
  // back the combined total across all five apps. Without it the shared limit
  // sits dormant — a kid could burn their whole allowance in SafeTunes and
  // SafeTube would never find out.
  //
  // Every 60s (and immediately on profile pick) is frequent enough for a limit
  // measured in minutes, and cheap: it's one request, and central only writes
  // when whole new minutes have accrued.
  //
  // Deliberately fire-and-forget — a failed sync must never interrupt playback.
  // The server side already falls back to SafeTube's own per-app limit whenever
  // the shared verdict is missing or stale.
  const syncSharedScreenTime = useAction(api.sharedScreenTime.sync);
  useEffect(() => {
    const kidProfileId = selectedProfile?._id;
    if (!kidProfileId) return;
    let cancelled = false;
    const run = () => {
      if (cancelled) return;
      syncSharedScreenTime({ kidProfileId }).catch(() => {
        /* offline or central down — per-app limit still applies */
      });
    };
    run();
    const id = setInterval(run, 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [selectedProfile?._id, syncSharedScreenTime]);

  // Boot from another Safe Family app's cross-app switcher. A kid pass (?kt=)
  // wins: it proves the kid was already authenticated in a sibling app, so we
  // drop them straight onto the player with no code screen AND no PIN. A bare
  // family code (?fc=ABCDEF) is the fallback — it only pre-fills the code so
  // the kid still picks a profile (and enters a PIN if set). Either way we
  // strip both params from the URL immediately so a live credential never
  // lingers in history/referrer. Runs once on mount.
  useEffect(() => {
    const url = new URL(window.location.href);
    const ktParam = url.searchParams.get('kt');
    const fcParam = url.searchParams.get('fc');
    if (!ktParam && !fcParam) return;

    // Strip the credentials from the URL right away.
    url.searchParams.delete('kt');
    url.searchParams.delete('fc');
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);

    const applyFamilyCode = () => {
      if (!fcParam) return;
      const normalized = fcParam.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (normalized.length === 6 && !familyCode) {
        setFamilyCode(normalized);
        setCodeInput(normalized);
      } else if (normalized.length > 0) {
        setCodeInput(normalized);
      }
    };

    const boot = async () => {
      if (ktParam) {
        try {
          const res = await redeemKidPass({ token: ktParam });
          if (res?.ok) {
            // Same as a successful profile + PIN login: set the family code and
            // the selected kid, then KidHome renders straight away.
            setFamilyCode(res.familyCode);
            setSelectedProfile(res.profile);
            setKidSession(res.kidSession ?? null);
            setCodeInput(res.familyCode);
            return;
          }
          // Pass failed (expired / no matching kid in this app). Fall back to
          // the family code the pass carried, if any, so the kid just picks a
          // profile instead of re-typing the code.
          if (res?.familyCode && !familyCode) {
            setFamilyCode(res.familyCode);
            setCodeInput(res.familyCode);
            return;
          }
        } catch {
          // network / server hiccup — fall through to the ?fc= behavior
        }
      }
      applyFamilyCode();
    };

    boot();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Validate family code when entered
  useEffect(() => {
    if (familyCode && user === null) {
      setError('Invalid family code');
    } else {
      setError('');
    }
  }, [familyCode, user]);

  // Update URL when code changes
  useEffect(() => {
    if (familyCode && user) {
      navigate(`/play/${familyCode}`, { replace: true });
    }
  }, [familyCode, user, navigate]);

  // Inside the kid door the door owns the family code: a code that matches no
  // family sends the kid back to the door's code screen, never to a second
  // code box in here.
  const badCode = embedded && !!familyCode && user === null;
  useEffect(() => {
    if (badCode) tellKidDoorBadCode();
  }, [badCode]);

  const handleCodeSubmit = (e) => {
    e.preventDefault();
    const trimmed = codeInput.trim();
    if (trimmed.length < 6) {
      setError("Your family code is 6 letters and numbers. Ask your parent!");
      return;
    }
    setError('');
    setFamilyCode(trimmed.toUpperCase());
  };

  const handleProfileSelect = (profile, session = null) => {
    setSelectedProfile(profile);
    setKidSession(session);
    saveRememberedKid(familyCode, profile, session);
  };

  const handleBackToProfiles = () => {
    setSelectedProfile(null);
    setKidSession(null);
    setPlayingVideo(null);
    forgetRememberedKid();
  };

  // Relaunch (the kid door reloads this page on every cold start of the
  // home-screen app): put back the kid this device last picked, as long as
  // it's the same family and that kid still exists. A different family code
  // forgets them. The kid session is only reused while it's still fresh.
  const [restoreTried, setRestoreTried] = useState(false);
  useEffect(() => {
    if (restoreTried || selectedProfile || !familyCode || !kidProfiles) return;
    setRestoreTried(true);
    const saved = readRememberedKid();
    if (!saved) return;
    if (saved.fc !== familyCode) {
      forgetRememberedKid();
      return;
    }
    const profile = kidProfiles.find((p) => p._id === saved.pid);
    if (!profile) {
      forgetRememberedKid();
      return;
    }
    setSelectedProfile(profile);
    setKidSession(saved.session && saved.at > Date.now() - KID_SESSION_REUSE_MS ? saved.session : null);
  }, [restoreTried, selectedProfile, familyCode, kidProfiles]);

  // Single source of truth for whether playback is currently allowed.
  // Returns a restriction object to block on, or null to allow.
  // `strict` fails CLOSED while the limit query is still loading — used for
  // unattended shorts auto-advance so a pending/stale query can't leak videos.
  const getPlaybackRestriction = ({ strict = false } = {}) => {
    if (currentProfile?.videoPaused) return { reason: 'paused_by_parent' };
    if (!canWatchStatus) return strict ? { reason: 'loading' } : null;
    if (!canWatchStatus.canWatch) return canWatchStatus;
    return null;
  };

  // 24h hour -> "12AM".."11AM".."12PM".."11PM" (0 and 12 must not render as "0").
  const formatHour12 = (h) => `${(h % 12) || 12}${h < 12 ? 'AM' : 'PM'}`;

  const showRestrictionModal = (restriction) => {
    // 'loading' is a transient unknown — block playback but don't flash a
    // scary "Time's Up" modal at the kid.
    if (restriction.reason === 'loading') return;
    setTimeLimitInfo(restriction);
    setShowTimeLimitModal(true);
  };

  // handlePlayVideo accepts optional context for shorts navigation
  // context: { shortsList: Video[], isFromChannel: boolean }
  const handlePlayVideo = (video, context = null) => {
    const restriction = getPlaybackRestriction();
    if (restriction) {
      showRestrictionModal(restriction);
      return;
    }
    setPlayingVideo(video);
    setPlayContext(context);
  };

  const handleCloseVideo = () => {
    setPlayingVideo(null);
    setPlayContext(null);
  };

  // Handle playing next short (called from VideoPlayer when a short ends).
  // Gated identically to handlePlayVideo — plus fail-closed while the limit
  // query is loading — because this auto-advance path previously bypassed the
  // daily cap entirely (a kid could binge shorts far past their limit:
  // observed 208 min against a 90 min cap).
  const handlePlayNextShort = (nextVideo) => {
    const restriction = getPlaybackRestriction({ strict: true });
    if (restriction) {
      setPlayingVideo(null);
      setPlayContext(null);
      showRestrictionModal(restriction);
      return;
    }
    // Keep same context but switch video
    setPlayingVideo(nextVideo);
  };

  // Inside the kid door: no code screen of our own. Wait quietly while the
  // door's code resolves (it arrives via ?fc= a moment after first paint).
  if (embedded && (!familyCode || !user)) {
    return (
      <div className="min-h-screen bg-brand-cream flex flex-col items-center justify-center p-6 text-center">
        {badCode ? (
          <p className="text-gray-600 max-w-xs">We couldn&apos;t find that family code. Check it with a parent.</p>
        ) : (
          <div className="w-10 h-10 rounded-full border-4 border-accent-200 border-t-accent-500 animate-spin" aria-label="Loading" />
        )}
      </div>
    );
  }

  // Family code entry screen
  if (!familyCode || !user) {
    return (
      <div className="min-h-screen bg-brand-cream flex flex-col items-center justify-center p-6">
        <div className="text-center mb-8">
          <div className="w-20 h-20 bg-accent-500 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg">
            <svg className="w-10 h-10 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <h1 className="text-3xl font-bold text-gray-900 mb-2">SafeTube</h1>
          <p className="text-gray-600">Enter your family code to watch videos</p>
        </div>

        <form onSubmit={handleCodeSubmit} className="w-full max-w-xs">
          <input
            type="text"
            value={codeInput}
            onChange={(e) => {
              setCodeInput(e.target.value.toUpperCase());
              if (error) setError('');
            }}
            placeholder="ABC123"
            maxLength={6}
            className="w-full text-center text-2xl font-mono tracking-widest bg-white border-2 border-gray-200 rounded-xl px-4 py-4 text-gray-900 placeholder-gray-500 focus:outline-none focus:border-accent-500 focus:ring-2 focus:ring-accent-100 uppercase shadow-sm"
            autoFocus
          />
          <p className="text-gray-500 text-xs text-center mt-2">
            6 letters and numbers from your parent
          </p>
          {error && (
            <p className="text-accent-500 text-sm text-center mt-2">{error}</p>
          )}
          <button
            type="submit"
            className="w-full mt-4 bg-accent-500 hover:bg-accent-600 text-white py-3 rounded-xl font-semibold transition shadow-md active:scale-[0.98]"
          >
            Let's Go! →
          </button>
        </form>

        {/* Parent Login Link */}
        <div className="mt-8 pt-8 border-t border-gray-200 w-full max-w-xs">
          <p className="text-center text-gray-500 text-sm">
            Are you a parent?{' '}
            <Link to="/login" className="text-accent-500 hover:text-accent-600 font-medium">
              Log in here →
            </Link>
          </p>
        </div>

        <div className="mt-8 pt-6 border-t border-gray-200 w-full max-w-xs">
          {!embedded && <SafeFamilySwitcher current="safetube" familyCode={codeInput} />}
        </div>
      </div>
    );
  }

  // Trial expired screen
  if (isTrialExpired) {
    return (
      <div className="min-h-screen bg-brand-cream flex flex-col items-center justify-center p-6">
        <div className="text-center max-w-sm">
          <div className="w-20 h-20 bg-orange-100 rounded-full flex items-center justify-center mx-auto mb-6">
            <svg className="w-10 h-10 text-orange-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <h1 className="text-2xl font-bold text-gray-900 mb-2">Videos are off right now</h1>
          <p className="text-gray-600 mb-6">
            Ask a parent to check the family account, then come back.
          </p>
          {!embedded && (
            <button
              onClick={() => setFamilyCode('')}
              className="bg-accent-500 hover:bg-accent-600 text-white px-6 py-3 rounded-xl font-semibold transition shadow-md"
            >
              Try a different code
            </button>
          )}
        </div>
      </div>
    );
  }

  // Profile selection screen
  if (!currentProfile) {
    return (
      <ProfileSelector
        profiles={kidProfiles || []}
        confirmEmailPending={!!kidProfilesData?.confirmEmailPending}
        onSelect={handleProfileSelect}
        familyCode={familyCode}
        onChangeCode={() => setFamilyCode('')}
      />
    );
  }

  // Kid's home screen (browse content)
  // IMPORTANT: Always render KidHome so it preserves state (selected channel, tab, etc.)
  // When a video is playing, KidHome is hidden but stays mounted
  // VideoPlayer renders via portal on top
  return (
    <>
      {/* Hide KidHome when video is playing, but keep it mounted to preserve state */}
      <div style={{ display: playingVideo ? 'none' : 'block' }}>
        <KidHome
          profile={currentProfile}
          channels={content?.channels || []}
          videos={content?.videos || []}
          onBack={handleBackToProfiles}
          onPlayVideo={handlePlayVideo}
          canWatchStatus={canWatchStatus}
          onSwitchProfile={handleBackToProfiles}
          kidSession={kidSession}
        />
      </div>

      {/* Video player (full screen) - renders via portal */}
      {/* key={playingVideo.videoId} forces React to unmount/remount when switching videos */}
      {playingVideo && (
        <VideoPlayer
          key={playingVideo.videoId}
          video={playingVideo}
          kidProfileId={currentProfile._id}
          onClose={handleCloseVideo}
          shortsList={playContext?.shortsList || []}
          isFromChannel={playContext?.isFromChannel || false}
          onPlayNext={handlePlayNextShort}
        />
      )}

      {/* Time Limit / Video Paused Modal */}
      {showTimeLimitModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full text-center shadow-xl">
            <div className={`w-16 h-16 mx-auto mb-4 rounded-full flex items-center justify-center ${
              timeLimitInfo?.reason === 'paused_by_parent' ? 'bg-accent-100' : 'bg-orange-100'
            }`}>
              {timeLimitInfo?.reason === 'paused_by_parent' ? (
                <svg className="w-10 h-10 text-accent-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
                </svg>
              ) : (
                <svg className="w-10 h-10 text-orange-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              )}
            </div>
            <h2 className="text-xl font-bold text-gray-900 mb-2">
              {timeLimitInfo?.reason === 'paused_by_parent' ? 'Videos Paused' : "Time's Up!"}
            </h2>
            <p className="text-gray-600 mb-4">
              {timeLimitInfo?.reason === 'paused_by_parent'
                ? "Your parent has paused video access. Ask them to turn it back on!"
                : timeLimitInfo?.reason === 'outside_hours'
                ? "It's not time for videos right now. Come back later!"
                : "You've watched enough videos for today. Come back tomorrow!"}
            </p>
            {timeLimitInfo?.minutesRemaining !== undefined && timeLimitInfo?.minutesRemaining <= 0 && timeLimitInfo?.reason !== 'outside_hours' && timeLimitInfo?.reason !== 'paused_by_parent' && (
              <p className="text-gray-500 text-sm mb-4">
                Daily limit: {Math.floor((timeLimitInfo?.dailyLimitMinutes || 0) / 60)}h {(timeLimitInfo?.dailyLimitMinutes || 0) % 60}m
              </p>
            )}
            {timeLimitInfo?.reason === 'outside_hours' && timeLimitInfo?.allowedStartHour !== undefined && (
              <p className="text-gray-500 text-sm mb-4">
                Videos are available {timeLimitInfo.allowedLabel || `${formatHour12(timeLimitInfo.allowedStartHour)} - ${formatHour12(timeLimitInfo.allowedEndHour)}`}
              </p>
            )}
            <button
              onClick={() => setShowTimeLimitModal(false)}
              className="w-full bg-accent-500 hover:bg-accent-600 text-white py-3 rounded-xl font-semibold transition"
            >
              OK
            </button>
          </div>
        </div>
      )}
    </>
  );
}

