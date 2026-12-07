import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useAction } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { COLORS } from '../constants/avatars';
import KidAvatarIcon from '../components/child/KidAvatarIcon';
import { Lock } from 'lucide-react';
import musicKitService from '../config/musickit';
import ChildDashboard from '../components/child/ChildDashboard';
import { useIsNativeApp } from '../hooks/useIsNativeApp';
import SafeFamilySwitcher from '../components/SafeFamilySwitcher';
import { isEmbedded, redirectKidToHubPlay } from '../lib/embed';
import { tellKidDoorBadCode } from '../lib/kidDoor';
import { stashPendingMusicToken } from '../hooks/useKidAppleMusicConnect';

function ChildLoginPage() {
  const navigate = useNavigate();
  const isNativeApp = useIsNativeApp();
  const [step, setStep] = useState('family-code'); // 'family-code', 'select-profile', 'enter-pin', 'dashboard'
  const [familyCode, setFamilyCode] = useState('');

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
  const [savedFamilyCode, setSavedFamilyCode] = useState('');
  const [selectedProfile, setSelectedProfile] = useState(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [kidProfile, setKidProfile] = useState(null);
  const attemptKidPin = useMutation(api.kidProfiles.attemptKidPin);
  const claimParentAppleMusic = useMutation(api.appleMusicConnection.claimForKid);
  const redeemKidPass = useMutation(api.kidPass.redeemKidPass);
  // One kid front door: opened directly under the hub, hand off to /play/tunes
  // (the code rides along); inside the hub's kid tabs, hide our own switcher.
  const embedded = isEmbedded();
  useEffect(() => {
    let fc = new URLSearchParams(window.location.search).get('fc');
    if (!fc) { try { fc = localStorage.getItem('safetunes_family_code'); } catch { /* ignore */ } }
    redirectKidToHubPlay(fc);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Boot: a cross-app kid pass (?kt=) wins, then a bare family code (?fc=),
  // then a saved localStorage session.
  useEffect(() => {
    let cancelled = false;
    const url = new URL(window.location.href);
    const ktParam = url.searchParams.get('kt');
    const fcParam = url.searchParams.get('fc');

    // Never leave a credential in the visible URL / history / referrer — strip
    // the pass and code immediately; we keep working from the captured values.
    if (ktParam || fcParam) {
      url.searchParams.delete('kt');
      url.searchParams.delete('fc');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    }

    const boot = async () => {
      // 1) Kid pass — arrived from a sibling app already signed in as this kid.
      if (ktParam) {
        try {
          const res = await redeemKidPass({ token: ktParam });
          if (cancelled) return;
          if (res?.ok && res.profile) {
            localStorage.setItem('safetunes_family_code', res.familyCode);
            localStorage.setItem('safetunes_kid_profile', JSON.stringify(res.profile));
            // Proof this device is this kid — needed to mint the next kid pass.
            if (res.kidSession) localStorage.setItem('safetunes_kid_session', res.kidSession);
            else localStorage.removeItem('safetunes_kid_session');
            localStorage.removeItem('safetunes_child_tab');
            setSavedFamilyCode(res.familyCode);
            setFamilyCode(res.familyCode);
            setKidProfile(res.profile);
            setStep('dashboard');
            return;
          }
          // Verified family but no matching profile here — pre-fill the code.
          if (res?.familyCode) {
            localStorage.setItem('safetunes_family_code', res.familyCode);
            setSavedFamilyCode(res.familyCode);
            setFamilyCode(res.familyCode);
            setStep('select-profile');
            return;
          }
        } catch {
          // fall through to fc / saved-session handling
        }
      }

      // 2) Bare family code. The kid door adds ?fc= to EVERY load of this
      // page, including each cold start of a home-screen app, so a kid who
      // already signed in on this device with this same code stays signed in
      // (exactly as a return visit to the old getsafetunes.com did, step 3).
      // Only a different code means a different family: forget the kid and
      // pick a profile. Without this, every relaunch asked for the PIN again.
      if (fcParam) {
        const normalized = fcParam.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (normalized.length === 6) {
          let savedCode = null;
          let savedProfile = null;
          try {
            savedCode = localStorage.getItem('safetunes_family_code');
            savedProfile = JSON.parse(localStorage.getItem('safetunes_kid_profile') || 'null');
          } catch { /* storage blocked or bad JSON: pick a profile */ }
          if (savedCode === normalized && savedProfile?._id && savedProfile?.userId) {
            setFamilyCode(normalized);
            setSavedFamilyCode(normalized);
            setKidProfile(savedProfile);
            setStep('dashboard');
            return;
          }
          if (savedCode !== normalized) {
            try { localStorage.removeItem('safetunes_kid_profile'); localStorage.removeItem('safetunes_kid_session'); } catch { /* ignore */ }
          }
          localStorage.setItem('safetunes_family_code', normalized);
          setFamilyCode(normalized);
          setSavedFamilyCode(normalized);
          setStep('select-profile');
          return;
        }
        if (normalized.length > 0) setFamilyCode(normalized);
      }

      // 3) Returning session from localStorage.
      const savedCode = localStorage.getItem('safetunes_family_code');
      const profileData = localStorage.getItem('safetunes_kid_profile');
      if (savedCode && profileData) {
        setSavedFamilyCode(savedCode);
        setKidProfile(JSON.parse(profileData));
        setStep('dashboard');
      } else if (savedCode) {
        setSavedFamilyCode(savedCode);
        setStep('select-profile');
      }
    };

    boot();
    return () => {
      cancelled = true;
    };
  }, []);

  // Initialize MusicKit in the background - don't block login
  useEffect(() => {
    const initMusicKit = async () => {
      try {
        // Use a timeout to prevent blocking the login flow on iOS
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('MusicKit init timeout')), 5000)
        );

        await Promise.race([
          musicKitService.initialize(),
          timeoutPromise
        ]);
      } catch (err) {
        // Don't block login if MusicKit fails - it will be initialized later when needed
        console.warn('MusicKit pre-initialization skipped:', err.message);
      }
    };
    initMusicKit();
  }, []);

  // Fetch kid profiles by family code
  const familyData = useQuery(
    api.kidProfiles.getKidProfilesByFamilyCode,
    savedFamilyCode ? { familyCode: savedFamilyCode } : 'skip'
  );

  // Once the family code is known, mirror the hub's universal settings so the
  // picker shows the hub's kids/PINs/pauses. Fire-and-forget; the profiles
  // query above is reactive and repaints when the sync lands.
  const pullFamilySync = useAction(api.familySync.pull);
  useEffect(() => {
    if (!savedFamilyCode) return;
    pullFamilySync({ familyCode: savedFamilyCode }).catch(() => {});
  }, [savedFamilyCode]); // eslint-disable-line react-hooks/exhaustive-deps

  const getColorClass = (colorId) => {
    const color = COLORS.find(c => c.id === colorId);
    return color ? color.class : COLORS[0].class;
  };

  const handleFamilyCodeSubmit = (e) => {
    e.preventDefault();
    const code = familyCode.toUpperCase().trim();

    if (code.length !== 6) {
      setError('Family code must be 6 characters');
      return;
    }

    // Save and move to profile selection
    localStorage.setItem('safetunes_family_code', code);
    setSavedFamilyCode(code);
    setStep('select-profile');
    setError('');
  };

  const handleProfileSelect = (profile) => {
    setSelectedProfile(profile);
    setPin('');
    setError('');

    // If profile has no PIN, log in directly (hasPin comes from the server;
    // the PIN itself never reaches the client)
    if (!profile.hasPin) {
      localStorage.setItem('safetunes_kid_profile', JSON.stringify(profile));
      localStorage.removeItem('safetunes_kid_session');
      // Clear any saved tab preference to start fresh on home
      localStorage.removeItem('safetunes_child_tab');
      setKidProfile(profile);
      setStep('dashboard');
    } else {
      // Has PIN, proceed to PIN entry
      setStep('enter-pin');
    }
  };

  const handlePinInput = (digit) => {
    if (pin.length < 4) {
      const newPin = pin + digit;
      setPin(newPin);

      // Auto-submit when 4 digits entered
      if (newPin.length === 4) {
        verifyPin(newPin);
      }
    }
  };

  const handleBackspace = () => {
    setPin(pin.slice(0, -1));
    setError('');
  };

  const verifyPin = async (pinToVerify) => {
    try {
      // Server-side check with failed-attempt lockout — the PIN (or its
      // hash) is never shipped to the kid client.
      const result = await attemptKidPin({
        profileId: selectedProfile._id,
        pin: pinToVerify,
      });
      if (result?.valid) {
        // The PIN is in hand, so borrow the parent's Apple Music sign-in now;
        // the dashboard applies it once MusicKit loads. Never blocks login.
        const familyCodeForClaim = localStorage.getItem('safetunes_family_code');
        if (familyCodeForClaim) {
          await claimParentAppleMusic({ profileId: selectedProfile._id, familyCode: familyCodeForClaim, pin: pinToVerify })
            .then((claim) => { if (claim?.status === 'ok') stashPendingMusicToken(claim.musicUserToken); })
            .catch(() => {});
        }
        // Success - save to localStorage. The kid session proves this device
        // entered this kid's PIN (required to mint a cross-app kid pass).
        localStorage.setItem('safetunes_kid_profile', JSON.stringify(selectedProfile));
        if (result.kidSession) localStorage.setItem('safetunes_kid_session', result.kidSession);
        else localStorage.removeItem('safetunes_kid_session');
        // Clear any saved tab preference to start fresh on home
        localStorage.removeItem('safetunes_child_tab');
        setKidProfile(selectedProfile);
        setStep('dashboard');
        return;
      }
      if (result?.locked) {
        const mins = Math.max(1, Math.ceil((result.retryAfterSeconds || 300) / 60));
        setError(`Too many tries — ask a parent, or wait ${mins} min`);
      } else {
        setError('Incorrect PIN');
      }
    } catch {
      setError('Something went wrong — try again');
    }
    setPin('');
  };

  const handleLogout = () => {
    localStorage.removeItem('safetunes_kid_profile');
    localStorage.removeItem('safetunes_kid_session');
    setKidProfile(null);
    setSelectedProfile(null);
    setPin('');
    // In native app, go to app landing page (skip splash); on web, stay on profile selection
    if (isNativeApp) {
      navigate('/app?skip=1');
    } else {
      setStep('select-profile');
    }
  };

  const handleChangeFamilyCode = () => {
    localStorage.removeItem('safetunes_family_code');
    localStorage.removeItem('safetunes_kid_profile');
    localStorage.removeItem('safetunes_kid_session');
    setSavedFamilyCode('');
    setFamilyCode('');
    setKidProfile(null);
    setSelectedProfile(null);
    setPin('');
    setStep('family-code');
  };

  // Show dashboard if logged in
  if (step === 'dashboard' && kidProfile) {
    return <ChildDashboard onLogout={handleLogout} />;
  }

  // Inside the kid door the door owns the family code: no code box of our
  // own (it would flash before ?fc= is read), a quiet spinner while the
  // family loads, and a code that matches no family goes back to the door.
  if (embedded && (step === 'family-code' || (step === 'select-profile' && familyData === undefined))) {
    return (
      <div className="min-h-screen bg-brand-cream flex items-center justify-center">
        <div className="w-10 h-10 rounded-full border-4 border-accent-200 border-t-accent-500 animate-spin" aria-label="Loading" />
      </div>
    );
  }
  if (embedded && savedFamilyCode && familyData === null && step === 'select-profile') {
    return <EmbeddedBadCode />;
  }

  // Show error if family code is invalid
  if (savedFamilyCode && familyData === null && step === 'select-profile') {
    return (
      <div className="min-h-screen bg-accent-100 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl p-8 max-w-md w-full text-center">
          <div className="w-20 h-20 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-6">
            <svg className="w-10 h-10 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
          </div>
          <h2 className="text-2xl font-display font-bold text-brand-navy mb-3">Invalid Family Code</h2>
          <p className="text-gray-600 mb-6">
            The family code "{savedFamilyCode}" doesn't exist. Ask your parent for the correct code.
          </p>
          <button
            onClick={handleChangeFamilyCode}
            className="w-full bg-accent-600 hover:bg-accent-700 text-white py-3 rounded-lg font-semibold transition"
          >
            Enter Different Code
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-brand-cream">
      <div className={`min-h-screen flex flex-col items-center p-4 ${embedded && step === 'select-profile' ? 'justify-start px-6 pt-12 sm:pt-20 pb-12' : 'justify-center'} ${embedded && step === 'enter-pin' ? 'py-6' : ''}`}>
        {/* Logo — inside the hub's kid tabs the shell already says where you are */}
        {!embedded && (
        <div className="mb-8 text-center">
          <div className="w-20 h-20 bg-accent-500 rounded-2xl flex items-center justify-center mx-auto mb-4 shadow-lg">
            <svg className="w-12 h-12 text-white" fill="currentColor" viewBox="0 0 88.994 96.651">
              <path d="M44.516,0v47.835c-.628.592-1.894-.232-2.774-.408-10.205-2.043-21.424,7.753-16.888,18.082,5.228,11.906,24.562,7.626,26.602-4.966.158-12.344.543-24.817.231-37.18-.01-.404-.181-.761-.194-1.16.138-.314.351-.336.66-.321.458.023,2.31.729,2.842.955,4.05,1.723,9.412,6.762,9.412,11.473v4.972c0,.135-.441.687-.1.894,1.809-2.076,3.087-4.729,3.459-7.48,1.916-14.144-14.809-18.642-16.24-30.063-.068-.546-.203-1.066.494-.894,11.509,2.848,22.868,6.412,34.333,9.432,1.504.879,2.371,2.06,2.527,3.837-.747,15.337,2.184,31.696-3.436,46.306-5.899,15.337-19.374,26.415-34.03,33-1.43.642-4.278,1.969-5.692,2.264-2.548.531-7.594-1.962-10.028-3.123C16.659,84.376,1.212,67.91.153,45.855c-.49-10.206.391-20.798,0-31.045.116-1.814,1.557-3.391,3.234-3.926L43.071.047l1.445-.047Z"/>
            </svg>
          </div>
          <h1 className="text-4xl font-display font-bold text-brand-navy mb-2">SafeTunes</h1>
          <p className="text-gray-600">Your Music, Your Way</p>
        </div>
        )}

        {/* Step 1: Enter Family Code */}
        {step === 'family-code' && (
          <div className="bg-white rounded-2xl shadow-2xl p-8 max-w-md w-full">
            <h2 className="text-2xl font-display font-bold text-brand-navy mb-2 text-center">Enter Family Code</h2>
            <p className="text-gray-600 mb-6 text-center">Ask your parent for your family's 6-character code</p>

            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg mb-4 text-sm">
                {error}
              </div>
            )}

            <form onSubmit={handleFamilyCodeSubmit}>
              <input
                type="text"
                value={familyCode}
                onChange={(e) => setFamilyCode(e.target.value.toUpperCase())}
                placeholder="ABC123"
                maxLength={6}
                className="w-full px-4 py-4 text-center text-2xl font-bold tracking-widest border-2 border-gray-300 rounded-lg focus:ring-2 focus:ring-accent-600 focus:border-transparent uppercase mb-4"
                autoFocus
              />
              <button
                type="submit"
                className="w-full bg-accent-600 hover:bg-accent-700 text-white py-4 rounded-lg font-semibold text-lg transition shadow-lg"
              >
                Continue
              </button>
            </form>

            <div className="mt-6 pt-6 border-t border-gray-200 text-center">
              <p className="text-sm text-gray-600 mb-2">Don't have a family code?</p>
              <button
                onClick={() => navigate('/app?skip=1')}
                className="text-accent-600 hover:text-accent-700 font-medium text-sm"
              >
                Back to login options
              </button>
            </div>

            {!embedded && (
              <div className="pt-6 mt-6 border-t border-gray-200">
                <SafeFamilySwitcher current="safetunes" familyCode={familyCode} />
              </div>
            )}
          </div>
        )}

        {/* Step 2: Select Profile — same picker look as SafeTube, SafeReads, SafeStudy */}
        {step === 'select-profile' && familyData && familyData.profiles && (
          <div className="w-full max-w-2xl flex flex-col items-center">
            <h1 className="font-display text-3xl font-semibold text-[#221D2E] text-center">Who's listening?</h1>
            {familyData.familyName && (
              <p className="mt-1 text-sm text-[#221D2E]/55 text-center">{familyData.familyName}'s Family</p>
            )}
            {!embedded && (
              <button
                onClick={handleChangeFamilyCode}
                className="mt-2 text-sm text-accent-600 hover:text-accent-700"
              >
                Change family code
              </button>
            )}

            {familyData.profiles.length === 0 ? (
              <div className="mt-8 bg-white rounded-3xl shadow-[0_8px_30px_rgba(34,29,46,0.08)] p-8 text-center max-w-sm">
                <p className="text-gray-600">{familyData.confirmEmailPending
                  ? 'Almost ready! Ask your parent to confirm their email. We sent them a link.'
                  : 'No profiles found. Ask your parent to create a profile for you!'}</p>
              </div>
            ) : (
              <div className="mt-8 flex flex-wrap justify-center gap-4 sm:gap-6">
                {familyData.profiles.map((profile) => (
                  <button
                    key={profile._id}
                    onClick={() => handleProfileSelect(profile)}
                    className="w-36 sm:w-40 flex flex-col items-center gap-3 rounded-3xl bg-white p-5 shadow-[0_8px_30px_rgba(34,29,46,0.08)] ring-1 ring-[#221D2E]/5 transition hover:-translate-y-0.5 hover:shadow-[0_12px_36px_rgba(34,29,46,0.12)] active:scale-[0.98]"
                  >
                    {profile.photoUrl ? (
                      <img src={profile.photoUrl} alt="" onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='; e.currentTarget.style.background = '#D9D3E8'; }} className="w-20 h-20 rounded-full object-cover shadow-md" />
                    ) : (
                      <div className={`w-20 h-20 ${getColorClass(profile.color)} rounded-full shadow-md flex items-center justify-center`}>
                        <KidAvatarIcon color={profile.color} className="w-9 h-9 text-white" />
                      </div>
                    )}
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate text-lg font-semibold text-[#221D2E]">{profile.name}</span>
                      {profile.hasPin && <Lock className="w-4 h-4 shrink-0 text-[#221D2E]/35" aria-label="Has a PIN" />}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Step 3: Enter PIN */}
        {step === 'enter-pin' && selectedProfile && (
          <div className="bg-white rounded-2xl shadow-2xl p-6 sm:p-8 max-w-md w-full">
            <button
              onClick={() => setStep('select-profile')}
              className="mb-2 -ml-2 min-h-[44px] px-2 text-accent-600 hover:text-accent-700 flex items-center"
            >
              <svg className="w-5 h-5 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              Back
            </button>

            <div className="text-center mb-6 sm:mb-8">
              {selectedProfile.photoUrl ? (
                <img src={selectedProfile.photoUrl} alt="" onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='; e.currentTarget.style.background = '#D9D3E8'; }} className="w-20 h-20 rounded-full object-cover mx-auto mb-4 shadow-md" />
              ) : (
                <div className={`w-20 h-20 ${getColorClass(selectedProfile.color)} rounded-full flex items-center justify-center mx-auto mb-4 shadow-md`}>
                  <KidAvatarIcon color={selectedProfile.color} className="w-9 h-9 text-white" />
                </div>
              )}
              <h2 className="text-2xl font-display font-bold text-brand-navy mb-2">{selectedProfile.name}</h2>
              <p className="text-gray-600">Enter your 4-digit PIN</p>
            </div>

            {error && (
              <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg mb-4 text-sm text-center">
                {error}
              </div>
            )}

            {/* PIN Dots */}
            <div className="flex justify-center gap-3 mb-8">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className={`w-4 h-4 rounded-full border-2 transition-all ${
                    pin.length > i
                      ? 'bg-accent-600 border-accent-600 scale-110'
                      : 'bg-white border-gray-300'
                  }`}
                />
              ))}
            </div>

            {/* Number Pad */}
            <div className="grid grid-cols-3 gap-3 mb-4">
              {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((num) => (
                <button
                  key={num}
                  onClick={() => handlePinInput(num.toString())}
                  className="bg-gray-100 hover:bg-gray-200 text-gray-900 text-2xl font-semibold py-6 rounded-xl transition active:scale-95"
                >
                  {num}
                </button>
              ))}
              <div></div>
              <button
                onClick={() => handlePinInput('0')}
                className="bg-gray-100 hover:bg-gray-200 text-gray-900 text-2xl font-semibold py-6 rounded-xl transition active:scale-95"
              >
                0
              </button>
              <button
                onClick={handleBackspace}
                className="bg-gray-100 hover:bg-gray-200 text-gray-900 py-6 rounded-xl transition active:scale-95 flex items-center justify-center"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2M3 12l6.414 6.414a2 2 0 001.414.586H19a2 2 0 002-2V7a2 2 0 00-2-2h-8.172a2 2 0 00-1.414.586L3 12z" />
                </svg>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Inside the kid door: the code matched no family. Tell the door, which shows
// its own code screen; this message only shows if that hand-off fails.
function EmbeddedBadCode() {
  useEffect(() => { tellKidDoorBadCode(); }, []);
  return (
    <div className="min-h-screen bg-brand-cream flex items-center justify-center p-6 text-center">
      <p className="text-gray-600 max-w-xs">We couldn&apos;t find that family code. Check it with a parent.</p>
    </div>
  );
}

export default ChildLoginPage;
