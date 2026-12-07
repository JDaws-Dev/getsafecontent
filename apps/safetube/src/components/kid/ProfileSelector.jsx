import { useState, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useMutation } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import { Lock } from 'lucide-react';
import { isEmbedded } from '../../lib/embed';
import KidAvatarIcon from './KidAvatarIcon';

export default function ProfileSelector({ profiles, onSelect, familyCode, onChangeCode, confirmEmailPending = false }) {
  const [isLoading, setIsLoading] = useState(false);
  const [selectedProfile, setSelectedProfile] = useState(null);
  const [pinInput, setPinInput] = useState(['', '', '', '']);
  const [pinError, setPinError] = useState('');
  const pinRefs = [useRef(), useRef(), useRef(), useRef()];
  // Inside the hub's kid tabs the shell has the logo, "Not you?" and "Parents",
  // so this screen drops its own top bar, family code and parent link.
  const embedded = isEmbedded();

  // Server-side PIN check with failed-attempt lockout
  const attemptKidPin = useMutation(api.kidProfiles.attemptKidPin);

  const submitPin = async (profile, pin) => {
    try {
      const result = await attemptKidPin({ profileId: profile._id, pin });
      if (result?.valid) {
        setIsLoading(true);
        // kidSession proves this device entered this kid's PIN; KidHome needs
        // it to mint the cross-app kid pass for the header switcher.
        onSelect(profile, result.kidSession ?? null);
        return;
      }
      if (result?.locked) {
        const mins = Math.max(1, Math.ceil((result.retryAfterSeconds || 300) / 60));
        setPinError(`Too many tries — ask a parent, or wait ${mins} min`);
      } else {
        setPinError('Wrong PIN');
      }
    } catch {
      setPinError('Something went wrong — try again');
    }
    setPinInput(['', '', '', '']);
    pinRefs[0].current?.focus();
  };

  const handleSelect = async (profile) => {
    // If profile has a PIN, show PIN entry (hasPin comes from the server;
    // the PIN itself never reaches the client)
    if (profile.hasPin) {
      setSelectedProfile(profile);
      setPinInput(['', '', '', '']);
      setPinError('');
      // Focus first input after render
      setTimeout(() => pinRefs[0].current?.focus(), 100);
      return;
    }

    // No PIN, proceed directly
    setIsLoading(true);
    await new Promise(resolve => setTimeout(resolve, 200));
    onSelect(profile);
  };

  const handlePinChange = (index, value) => {
    // Only allow digits
    if (value && !/^\d$/.test(value)) return;

    setPinError('');
    const newPin = [...pinInput];
    newPin[index] = value;
    setPinInput(newPin);

    // Auto-advance to next input
    if (value && index < 3) {
      pinRefs[index + 1].current?.focus();
    }

    // Auto-submit when all 4 digits entered
    if (value && index === 3 && newPin.every(d => d !== '') && selectedProfile) {
      submitPin(selectedProfile, newPin.join(''));
    }
  };

  const handlePinKeyDown = (index, e) => {
    if (e.key === 'Backspace' && !pinInput[index] && index > 0) {
      pinRefs[index - 1].current?.focus();
    }
  };

  const handleCancelPin = () => {
    setSelectedProfile(null);
    setPinInput(['', '', '', '']);
    setPinError('');
  };

  // Color class mapping
  const getColorClass = (color) => ({
    red: 'bg-accent-500',
    orange: 'bg-orange-500',
    yellow: 'bg-yellow-500',
    green: 'bg-green-500',
    blue: 'bg-blue-500',
    purple: 'bg-purple-500',
    pink: 'bg-pink-500',
  }[color] || 'bg-accent-500');

  return (
    <div className="min-h-screen bg-brand-cream flex flex-col">
      {/* Header */}
      {!embedded && (
      <header className="px-6 py-4 flex justify-between items-center">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-accent-500 rounded-xl flex items-center justify-center shadow-md">
            <svg className="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
          </div>
          <span className="font-display font-bold text-brand-navy text-lg">SafeTube</span>
        </div>
        <button
          onClick={onChangeCode}
          className="text-gray-500 hover:text-gray-700 text-sm transition flex items-center gap-1"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 17l-5-5m0 0l5-5m-5 5h12" />
          </svg>
          Change Code
        </button>
      </header>
      )}

      {/* Main Content */}
      <main className={`flex-1 flex flex-col items-center px-6 ${embedded && !selectedProfile ? 'justify-start pt-12 sm:pt-20 pb-12' : 'justify-center py-12'}`}>
        {/* PIN Entry Screen */}
        {selectedProfile ? (
          <div className="text-center">
            {selectedProfile.photoUrl ? (
              <img src={selectedProfile.photoUrl} alt="" onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='; e.currentTarget.style.background = '#D9D3E8'; }} className="w-24 h-24 mx-auto mb-4 rounded-full object-cover shadow-lg" />
            ) : (
              <div className={`w-24 h-24 mx-auto mb-4 rounded-full ${getColorClass(selectedProfile.color)} flex items-center justify-center shadow-lg`}>
                <KidAvatarIcon color={selectedProfile.color} className="w-11 h-11 text-white" />
              </div>
            )}
            <h1 className="text-2xl font-bold text-gray-900 mb-2">{selectedProfile.name}</h1>
            <p className="text-gray-600 mb-6">Enter your 4-digit PIN</p>

            {/* PIN Input */}
            <div className="flex justify-center gap-3 mb-4">
              {pinInput.map((digit, index) => (
                <input
                  key={index}
                  ref={pinRefs[index]}
                  type="tel"
                  inputMode="numeric"
                  maxLength={1}
                  value={digit}
                  onChange={(e) => handlePinChange(index, e.target.value)}
                  onKeyDown={(e) => handlePinKeyDown(index, e)}
                  className={`w-14 h-14 text-center text-2xl font-bold text-gray-900 border-2 rounded-xl focus:outline-none focus:ring-2 transition ${
                    pinError
                      ? 'border-accent-300 bg-accent-50 focus:ring-accent-200 focus:border-accent-500'
                      : 'border-gray-200 bg-white focus:ring-accent-100 focus:border-accent-500'
                  }`}
                  autoComplete="off"
                />
              ))}
            </div>

            {pinError && (
              <p className="text-accent-500 text-sm mb-4">{pinError}</p>
            )}

            <button
              onClick={handleCancelPin}
              className="text-gray-500 hover:text-gray-700 text-sm font-medium"
            >
              ← Choose different profile
            </button>
          </div>
        ) : (
          <>
            {/* Same picker look as SafeTunes, SafeReads, SafeStudy */}
            <h1 className="font-display text-3xl font-semibold text-[#221D2E] text-center mb-8">Who's watching?</h1>

            {profiles.length === 0 ? (
              <div className="text-center bg-white rounded-2xl p-8 shadow-sm border border-gray-100 max-w-sm">
                <div className="w-20 h-20 mx-auto mb-4 bg-accent-100 rounded-full flex items-center justify-center">
                  <svg className="w-10 h-10 text-accent-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                </div>
                {confirmEmailPending ? (
                  <p className="text-gray-700 font-medium">Almost ready! Ask your parent to confirm their email. We sent them a link.</p>
                ) : (
                  <>
                    <p className="text-gray-700 font-medium mb-2">No profiles found for this family code.</p>
                    <p className="text-gray-500 text-sm">Ask your parent to create a profile for you.</p>
                  </>
                )}
              </div>
            ) : (
              <div className="flex flex-wrap justify-center gap-4 sm:gap-6 max-w-2xl">
                {profiles.map((profile) => (
                  <button
                    key={profile._id}
                    onClick={() => handleSelect(profile)}
                    disabled={isLoading}
                    className="w-36 sm:w-40 flex flex-col items-center gap-3 rounded-3xl bg-white p-5 shadow-[0_8px_30px_rgba(34,29,46,0.08)] ring-1 ring-[#221D2E]/5 transition hover:-translate-y-0.5 hover:shadow-[0_12px_36px_rgba(34,29,46,0.12)] active:scale-[0.98] disabled:opacity-50"
                  >
                    {profile.photoUrl ? (
                      <img src={profile.photoUrl} alt="" onError={(e) => { e.currentTarget.onerror = null; e.currentTarget.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='; e.currentTarget.style.background = '#D9D3E8'; }} className="w-20 h-20 rounded-full object-cover shadow-md" />
                    ) : (
                      <div className={`w-20 h-20 rounded-full shadow-md flex items-center justify-center ${getColorClass(profile.color)}`}>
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
          </>
        )}

        {/* Family Code Display - hidden during PIN entry, and in the hub's kid tabs */}
        {!selectedProfile && !embedded && (
          <>
            <div className="mt-12 text-center">
              <p className="text-gray-500 text-sm">Family Code</p>
              <p className="text-gray-400 font-mono text-lg tracking-widest">{familyCode}</p>
            </div>

            {/* Parent Login Link */}
            <div className="mt-8 pt-8 border-t border-gray-200">
              <p className="text-center text-gray-500 text-sm">
                Are you a parent?{' '}
                <Link to="/login" className="text-accent-500 hover:text-accent-600 font-medium">
                  Log in here →
                </Link>
              </p>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
