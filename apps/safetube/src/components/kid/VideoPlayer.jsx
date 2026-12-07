import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { createPortal } from 'react-dom';
import { api } from '../../../convex/_generated/api';

/**
 * How long the play-span timer keeps crediting time after the YouTube player
 * last reported its position. Two missed 1s polls plus slack — long enough to
 * ride out a hiccup, short enough that a closed laptop can't bank hours.
 */
const STALL_GRACE_MS = 5000;

/**
 * A friendly name for the kid's device, for the parent's "couldn't play on
 * Isabella's Chromebook" alert. Only ever one of a fixed set of words; the
 * server re-checks it against the same list.
 */
function friendlyDeviceLabel() {
  if (typeof navigator === 'undefined') return 'device';
  const ua = navigator.userAgent || '';
  if (/CrOS/i.test(ua)) return 'Chromebook';
  if (/iPad/i.test(ua)) return 'iPad';
  // iPadOS 13+ reports itself as a Mac; touch support gives it away.
  if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return 'iPad';
  if (/iPhone|iPod/i.test(ua)) return 'iPhone';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows';
  return 'device';
}

// Custom YouTube player using postMessage API (no youtube.com/iframe_api script needed)
// This allows playback on Family Link devices without whitelisting youtube.com
// Props:
// - video: the current video object
// - kidProfileId: for recording watch history
// - onClose: called when user closes player
// - shortsList: optional array of shorts for "next short" functionality
// - isFromChannel: if true, next short stays in same channel; if false, random from all shorts
// - onPlayNext: callback to play next video (receives video object)
export default function VideoPlayer({ video, kidProfileId, onClose, shortsList = [], isFromChannel = false, onPlayNext }) {
  const iframeRef = useRef(null);
  const containerRef = useRef(null);
  const progressIntervalRef = useRef(null);
  const watchIdRef = useRef(null);
  const watchStartTimeRef = useRef(null); // legacy: first-play wall-clock anchor
  const endTriggeredRef = useRef(false); // Prevent multiple end triggers

  // Apr 2026 fix: track *active playback time*, not wall-clock since the
  // player loaded. Old behavior counted seconds while the video was paused,
  // backgrounded, or left open overnight — Bella's account logged 19+ hour
  // days through pure idle time.
  //
  // playStartedAtRef: Date.now() of the current PLAYING span, or null if not playing.
  // accumulatedPlayMsRef: total ms spent in PLAYING state across all spans.
  const playStartedAtRef = useRef(null);
  const accumulatedPlayMsRef = useRef(0);
  const periodicSaveIntervalRef = useRef(null);
  // Guards a double recordWatch: the YouTube `onReady` postMessage and the
  // iframe `onload` timer both used to fire one, ~0.5s apart, so every play
  // wrote TWO watchHistory rows (one with a duration, one stuck at null) and
  // every "videos watched" count in the parent dashboard was exactly doubled.
  const watchRecordedRef = useRef(false);
  // Last time the player actually told us where it was. The play-span timer
  // trusted `playStartedAtRef` unconditionally, so when the iframe stopped
  // reporting — backgrounded tab, sleeping laptop, dead network — the 30s
  // periodic save kept writing an ever-growing figure. That is where the
  // 280-minute rows on a 4-minute karaoke track came from, and those minutes
  // fed the family-wide screen-time cap.
  const lastProgressAtRef = useRef(Date.now());

  const [isReady, setIsReady] = useState(false);
  // 'unreachable' — YouTube never answered (blocked device/network).
  // 'unavailable' — YouTube answered but refuses to play this video here.
  // Without this the kid gets a spinner forever and no idea why.
  const [loadFailed, setLoadFailed] = useState(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const heardFromPlayerRef = useRef(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [hasEnded, setHasEnded] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [showControls, setShowControls] = useState(true);
  const controlsTimeoutRef = useRef(null);
  // Mirrors showControls for event handlers, and remembers whether controls
  // were already on screen when the current tap began (the outer touchstart
  // turns them on before the tap's click lands).
  const showControlsRef = useRef(true);
  const controlsWereVisibleRef = useRef(true);
  useEffect(() => { showControlsRef.current = showControls; }, [showControls]);
  // Progress-bar dragging: while the kid scrubs, the player's own time reports
  // must not yank the thumb back.
  const [isScrubbing, setIsScrubbing] = useState(false);
  const scrubbingRef = useRef(false);
  const scrubTimeRef = useRef(0);

  // Watch history mutations
  const recordWatch = useMutation(api.watchHistory.recordWatch);
  const updateWatchDuration = useMutation(api.watchHistory.updateWatchDuration);
  const reportPlaybackFailure = useMutation(api.playbackAlerts.reportPlaybackFailure);
  // Once per player: retries and re-renders shouldn't re-report. The server
  // also caps it at one parent email per kid per day.
  const failureReportedRef = useRef(false);

  // Apr 2026: reactive canWatch check. Updates when periodic saves push new
  // watchDurationSeconds to the DB. When the limit is hit mid-playback we
  // auto-close instead of waiting for the next video to gate.
  // Passing the video also makes the server re-check it is still approved, so a
  // video the parent removes stops mid-play.
  const canWatchStatus = useQuery(
    api.timeLimits.canWatch,
    kidProfileId
      ? {
          kidProfileId,
          videoId: video.videoId,
          channelId: video.channelId || undefined,
          channelTitle: video.channelTitle || undefined,
        }
      : 'skip'
  );

  useEffect(() => {
    if (canWatchStatus && canWatchStatus.canWatch === false) {
      // Limit reached (or hours ended) — stop playback immediately, then wrap up
      // and bounce to KidPlayer, which shows the time-limit modal.
      // Pause FIRST so nothing keeps playing during the async save. Do NOT gate
      // on watchIdRef here: if the denial arrives before recordWatch() has
      // resolved, we must still stop — saveWatchDuration() already no-ops when
      // there is no watch id yet.
      sendCommand('pauseVideo');
      endPlaySpan();
      saveWatchDuration().finally(() => {
        onClose();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canWatchStatus?.canWatch]);

  // Format time as M:SS
  const formatTime = (seconds) => {
    if (!seconds || isNaN(seconds)) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  // Compute total active playback time so far (ms).
  // = accumulated time from completed PLAYING spans + current span if playing.
  const getActivePlayMs = useCallback(() => {
    let total = accumulatedPlayMsRef.current;
    if (playStartedAtRef.current !== null) {
      // Only credit time up to the last heartbeat from the player (plus a
      // short grace). If the player has gone quiet, playback has stopped
      // even though nothing told us so.
      const creditUntil = Math.min(
        Date.now(),
        lastProgressAtRef.current + STALL_GRACE_MS
      );
      total += Math.max(0, creditUntil - playStartedAtRef.current);
    }
    return total;
  }, []);

  // Mark the start of a PLAYING span. No-op if already playing.
  const beginPlaySpan = useCallback(() => {
    if (playStartedAtRef.current === null) {
      playStartedAtRef.current = Date.now();
    }
  }, []);

  // End the current PLAYING span and roll its time into the accumulator.
  // Idempotent — safe to call when not playing.
  const endPlaySpan = useCallback(() => {
    if (playStartedAtRef.current !== null) {
      accumulatedPlayMsRef.current += Date.now() - playStartedAtRef.current;
      playStartedAtRef.current = null;
    }
  }, []);

  // Save watch duration. Records active playback time only.
  const saveWatchDuration = useCallback(async () => {
    if (!watchIdRef.current) return;
    const watchDurationSeconds = Math.round(getActivePlayMs() / 1000);
    if (watchDurationSeconds <= 0) return;
    try {
      await updateWatchDuration({
        watchId: watchIdRef.current,
        watchDurationSeconds,
        kidProfileId: kidProfileId || undefined,
      });
    } catch (err) {
      console.error('Failed to update watch duration:', err);
    }
  }, [updateWatchDuration, getActivePlayMs, kidProfileId]);

  // Auto-hide controls after 3 seconds
  const resetControlsTimeout = useCallback(() => {
    if (controlsTimeoutRef.current) {
      clearTimeout(controlsTimeoutRef.current);
    }
    setShowControls(true);
    if (isPlaying) {
      controlsTimeoutRef.current = setTimeout(() => {
        setShowControls(false);
      }, 3000);
    }
  }, [isPlaying]);

  // Send command to YouTube iframe via postMessage
  const sendCommand = useCallback((func, args = '') => {
    if (iframeRef.current?.contentWindow) {
      const message = JSON.stringify({ event: 'command', func, args });
      iframeRef.current.contentWindow.postMessage(message, '*');
    }
  }, []);

  // Initialize player and set up message listener
  useEffect(() => {
    // Fresh video → fresh watch row, fresh timers. These refs outlive the
    // effect, so without this a second video in the same session would never
    // record (guard still true) and would inherit a stale heartbeat.
    watchRecordedRef.current = false;
    watchIdRef.current = null;
    accumulatedPlayMsRef.current = 0;
    playStartedAtRef.current = null;
    lastProgressAtRef.current = Date.now();
    heardFromPlayerRef.current = false;
    setLoadFailed(null);
    setIsReady(false);

    // Create container outside React's DOM
    const container = document.createElement('div');
    container.id = 'yt-player-portal';
    container.style.cssText = 'position:fixed;inset:0;z-index:9998;background:black;display:flex;align-items:center;justify-content:center;';
    document.body.appendChild(container);
    containerRef.current = container;

    // Create iframe directly (no API script needed!)
    const iframe = document.createElement('iframe');
    iframe.id = 'yt-player-inner';
    // pointer-events:none blocks ALL clicks on the iframe - kids can't click anything
    iframe.style.cssText = 'width:100%;height:100%;border:none;pointer-events:none;';
    iframe.allow = 'accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture';
    iframe.allowFullscreen = false;
    // Sandbox to prevent navigation - allow scripts and same-origin for playback
    iframe.sandbox = 'allow-scripts allow-same-origin';

    // Use youtube-nocookie.com with maximum lockdown parameters:
    // - enablejsapi=1: allows postMessage control
    // - autoplay=1: start playing immediately
    // - controls=0: hide YouTube's controls completely
    // - disablekb=1: disable keyboard shortcuts
    // - fs=0: disable fullscreen button
    // - iv_load_policy=3: hide annotations
    // - modestbranding=1: minimal YouTube branding
    // - rel=0: don't show related videos from other channels
    // - showinfo=0: hide video title/uploader (deprecated but still helps)
    // - playsinline=1: play inline on mobile
    // - cc_load_policy=0: don't auto-show captions
    // NOTE: pointer-events:none on iframe blocks all clicks, so end-screen suggestions can't be tapped
    iframe.src = `https://www.youtube-nocookie.com/embed/${video.videoId}?enablejsapi=1&autoplay=1&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&rel=0&showinfo=0&playsinline=1&cc_load_policy=0&origin=${encodeURIComponent(window.location.origin)}`;

    container.appendChild(iframe);
    iframeRef.current = iframe;

    // Add CSS to hide any YouTube branding/watermark that might show through
    const style = document.createElement('style');
    style.id = 'yt-player-hide-branding';
    style.textContent = `
      #yt-player-portal iframe {
        pointer-events: none !important;
      }
    `;
    document.head.appendChild(style);

    // Handle messages from YouTube iframe
    const handleMessage = (event) => {
      // Only accept messages from youtube-nocookie.com
      if (!event.origin.includes('youtube')) return;
      heardFromPlayerRef.current = true;

      try {
        const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;

        // YouTube loaded but won't play this one (embedding disabled, removed,
        // region-locked). Tell the kid rather than sit on a black screen.
        if (data.event === 'onError') {
          setLoadFailed('unavailable');
          return;
        }

        if (data.event === 'onReady') {
          setIsReady(true);
          setIsPlaying(true);
          watchStartTimeRef.current = Date.now();
          beginPlaySpan();

          // Record watch (once per video — see watchRecordedRef)
          if (kidProfileId && !watchRecordedRef.current) {
            watchRecordedRef.current = true;
            recordWatch({
              kidProfileId,
              videoId: video.videoId,
              title: video.title,
              thumbnailUrl: video.thumbnailUrl,
              channelTitle: video.channelTitle,
              channelId: video.channelId || undefined,
            }).then(result => {
              // recordWatch now returns { watchId, blocked, timeStatus }.
              // Tolerate the bare-id shape too, so a stale cached bundle talking
              // to the new backend still tracks duration instead of silently
              // recording zero minutes.
              watchIdRef.current = result?.watchId ?? result;
            }).catch(err => {
              watchRecordedRef.current = false;
              console.error('Failed to record watch:', err);
            });
          }
        }

        if (data.event === 'onStateChange') {
          const state = data.info;
          console.log('[VideoPlayer] State change:', state);
          if (state === 1) { // PLAYING
            setIsPlaying(true);
            setHasEnded(false);
            endTriggeredRef.current = false;
            beginPlaySpan();
          } else if (state === 2) { // PAUSED
            setIsPlaying(false);
            endPlaySpan();
            // Persist what we have so canWatch sees up-to-date totals between videos
            saveWatchDuration();
          } else if (state === 3) { // BUFFERING — treat as not actively playing
            endPlaySpan();
          } else if (state === 0) { // ENDED
            if (!endTriggeredRef.current) {
              console.log('%c[VideoPlayer] End detected via state change', 'color: lime; font-weight: bold;');
              endTriggeredRef.current = true;
              setIsPlaying(false);
              setHasEnded(true);
              endPlaySpan();
              saveWatchDuration();
            }
          }
        }

        if (data.event === 'infoDelivery' && data.info) {
          // The player says it is playing: make sure the timer is running,
          // whatever path got us here. Never while the tab is hidden.
          if (data.info.playerState === 1 && !document.hidden) beginPlaySpan();
          else if (data.info.playerState === 2 || data.info.playerState === 0) endPlaySpan();
          if (data.info.currentTime !== undefined) {
            lastProgressAtRef.current = Date.now();
            if (!scrubbingRef.current) setCurrentTime(data.info.currentTime);
            // Fallback end detection: if currentTime is within 1.5 seconds of duration, consider video ended
            // This catches cases where YouTube doesn't send the ENDED state
            if (!endTriggeredRef.current && data.info.duration && data.info.duration > 0 &&
                data.info.currentTime >= data.info.duration - 1.5) {
              console.log('%c[VideoPlayer] End detected via time check:', 'color: lime; font-weight: bold;', data.info.currentTime, '/', data.info.duration);
              endTriggeredRef.current = true;
              setIsPlaying(false);
              setHasEnded(true);
              endPlaySpan();
              saveWatchDuration();
            }
          }
          if (data.info.duration !== undefined && data.info.duration > 0) {
            setDuration(data.info.duration);
          }
        }
      } catch (e) {
        // Ignore parse errors from non-JSON messages
      }
    };

    // Leaving the tab pauses the video. Chrome keeps a hidden tab playing, and
    // the timer used to stop on hide and never restart on return, so one tab
    // switch meant unlimited uncounted watching (Dec 2026 kid-escape audit).
    // Pausing makes the kid press play again, which restarts the timer.
    const handleVisibility = () => {
      if (document.hidden) {
        sendCommand('pauseVideo');
        endPlaySpan();
        saveWatchDuration();
      } else {
        lastProgressAtRef.current = Date.now();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    window.addEventListener('message', handleMessage);

    // If YouTube hasn't said a word by now, the device can't reach it. The
    // iframe's own onload is not a reliable signal — a filtered request may
    // never fire it, or may fire it for an error page — so we key off the
    // player actually talking back.
    const loadTimer = setTimeout(() => {
      if (!heardFromPlayerRef.current) setLoadFailed('unreachable');
    }, 15000);

    // When iframe loads, start listening for events
    iframe.onload = () => {
      // Send listening command to start receiving events
      setTimeout(() => {
        if (iframe.contentWindow) {
          iframe.contentWindow.postMessage('{"event":"listening"}', '*');
          setIsReady(true);
          setIsPlaying(true);
          watchStartTimeRef.current = Date.now();
          beginPlaySpan();

          // Record watch (once per video — see watchRecordedRef)
          if (kidProfileId && !watchRecordedRef.current) {
            watchRecordedRef.current = true;
            recordWatch({
              kidProfileId,
              videoId: video.videoId,
              title: video.title,
              thumbnailUrl: video.thumbnailUrl,
              channelTitle: video.channelTitle,
              channelId: video.channelId || undefined,
            }).then(result => {
              // recordWatch now returns { watchId, blocked, timeStatus }.
              // Tolerate the bare-id shape too, so a stale cached bundle talking
              // to the new backend still tracks duration instead of silently
              // recording zero minutes.
              watchIdRef.current = result?.watchId ?? result;
            }).catch(err => {
              watchRecordedRef.current = false;
              console.error('Failed to record watch:', err);
            });
          }
        }
      }, 500);

      // Start progress polling
      progressIntervalRef.current = setInterval(() => {
        if (iframe.contentWindow) {
          // Request current time info
          iframe.contentWindow.postMessage('{"event":"listening"}', '*');
        }
      }, 1000);

      // Apr 2026: persist watch duration every 30s during playback so the
      // server-side daily-limit check (timeLimits.canWatch) can reject the
      // *next* video correctly. Without this, watchDurationSeconds stays at 0
      // until the kid closes the video, and the limit gate misses session-long
      // viewing.
      periodicSaveIntervalRef.current = setInterval(() => {
        saveWatchDuration();
      }, 30 * 1000);
    };

    return () => {
      // Close any open play span so the last stretch is counted once and never
      // keeps growing after the player is gone.
      endPlaySpan();
      window.removeEventListener('message', handleMessage);
      document.removeEventListener('visibilitychange', handleVisibility);
      clearTimeout(loadTimer);
      if (progressIntervalRef.current) clearInterval(progressIntervalRef.current);
      if (periodicSaveIntervalRef.current) clearInterval(periodicSaveIntervalRef.current);
      if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
      container.remove();
      // Clean up the style element
      const styleEl = document.getElementById('yt-player-hide-branding');
      if (styleEl) styleEl.remove();
    };
  }, [video.videoId, kidProfileId, recordWatch, saveWatchDuration, beginPlaySpan, endPlaySpan, loadAttempt]);

  // The device couldn't reach the video player at all (usually a Family Link /
  // Screen Time allow-list without youtube-nocookie.com). Tell the parent, so
  // the kid isn't the one left to "fix YouTube". Fire-and-forget: a failed
  // report must never get in the way of the kid's screen.
  useEffect(() => {
    if (loadFailed !== 'unreachable' || !kidProfileId || failureReportedRef.current) return;
    failureReportedRef.current = true;
    reportPlaybackFailure({ kidProfileId, deviceLabel: friendlyDeviceLabel() })
      .catch((err) => console.warn('[VideoPlayer] Playback-failure report skipped:', err?.message ?? err));
  }, [loadFailed, kidProfileId, reportPlaybackFailure]);

  // Control handlers
  const togglePlayPause = () => {
    if (isPlaying) {
      sendCommand('pauseVideo');
    } else {
      sendCommand('playVideo');
    }
    resetControlsTimeout();
  };

  // Progress bar: tap OR drag to seek (pointer events cover mouse, touch and
  // pen). The thumb follows the finger; the actual seek happens on release so
  // the iframe isn't flooded with seekTo calls.
  const timeFromPointer = (e, bar) => {
    const rect = bar.getBoundingClientRect();
    if (!rect.width) return 0;
    const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    return percent * duration;
  };

  const handleScrubStart = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!duration || duration <= 0) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* old browsers */ }
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    setShowControls(true);
    scrubbingRef.current = true;
    setIsScrubbing(true);
    const t = timeFromPointer(e, e.currentTarget);
    scrubTimeRef.current = t;
    setCurrentTime(t);
  };

  const handleScrubMove = (e) => {
    if (!scrubbingRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const t = timeFromPointer(e, e.currentTarget);
    scrubTimeRef.current = t;
    setCurrentTime(t);
  };

  const handleScrubEnd = (e) => {
    if (!scrubbingRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
    scrubbingRef.current = false;
    setIsScrubbing(false);
    const newTime = scrubTimeRef.current;
    sendCommand('seekTo', [newTime, true]);
    setCurrentTime(newTime);
    setTimeout(() => sendCommand('playVideo'), 100);
    resetControlsTimeout();
  };

  const handleScrubCancel = () => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    setIsScrubbing(false);
    resetControlsTimeout();
  };

  const skipForward = () => {
    const newTime = Math.min(currentTime + 10, duration);
    sendCommand('seekTo', [newTime, true]);
    setCurrentTime(newTime);
    setTimeout(() => sendCommand('playVideo'), 100);
    resetControlsTimeout();
  };

  const skipBackward = () => {
    const newTime = Math.max(currentTime - 10, 0);
    sendCommand('seekTo', [newTime, true]);
    setCurrentTime(newTime);
    setTimeout(() => sendCommand('playVideo'), 100);
    resetControlsTimeout();
  };

  const handleClose = async () => {
    sendCommand('pauseVideo');
    endPlaySpan();
    await saveWatchDuration();
    onClose();
  };

  const handleReplay = () => {
    setHasEnded(false);
    endTriggeredRef.current = false; // Reset so end can trigger again
    sendCommand('seekTo', [0, true]);
    sendCommand('playVideo');
    resetControlsTimeout();
  };

  // A tap on the video while the controls are hidden only brings them back
  // (it used to pause the video too). Once they're showing, a tap plays/pauses.
  const handleOverlayPointerDown = () => {
    controlsWereVisibleRef.current = showControlsRef.current;
  };

  const handleOverlayClick = () => {
    if (hasEnded) return;
    if (!controlsWereVisibleRef.current) {
      controlsWereVisibleRef.current = true;
      resetControlsTimeout();
      return;
    }
    togglePlayPause();
  };

  const handleOverlayMove = () => {
    resetControlsTimeout();
  };

  // Get next short to play - memoized so random selection is stable
  // This ensures the preview and the button both show/play the same video
  const nextShortCandidate = useMemo(() => {
    if (!shortsList || shortsList.length === 0) return null;

    if (isFromChannel) {
      // From channel page: get next short from same channel (sequential)
      const channelShorts = shortsList.filter(s => s.channelId === video.channelId);
      const currentIndex = channelShorts.findIndex(s => s.videoId === video.videoId);
      if (currentIndex >= 0 && currentIndex < channelShorts.length - 1) {
        return channelShorts[currentIndex + 1];
      }
      // If at end, loop back to first
      if (channelShorts.length > 1) {
        return channelShorts[0];
      }
      return null;
    } else {
      // From main page: get random short (excluding current)
      // Random is picked ONCE and cached for this video session
      const otherShorts = shortsList.filter(s => s.videoId !== video.videoId);
      if (otherShorts.length === 0) return null;
      return otherShorts[Math.floor(Math.random() * otherShorts.length)];
    }
  }, [shortsList, isFromChannel, video.channelId, video.videoId]);

  const handleNextShort = async () => {
    // Use the memoized nextShortCandidate so it matches the preview
    if (nextShortCandidate && onPlayNext) {
      sendCommand('pauseVideo');
      endPlaySpan();
      await saveWatchDuration();
      onPlayNext(nextShortCandidate);
    }
  };

  // Check if this is a short (<=180 seconds or has #shorts in title)
  // Need to check durationSeconds exists and is > 0 before comparing, otherwise undefined <= 180 returns false
  const isShort = (video.durationSeconds > 0 && video.durationSeconds <= 180) || (video.title && /#shorts?/i.test(video.title));
  const hasNextShort = isShort && shortsList.length > 0 && nextShortCandidate !== null;

  // Debug logging for shorts navigation
  console.log('%c[VideoPlayer] Shorts debug:', 'color: yellow; font-weight: bold;', {
    videoId: video.videoId,
    durationSeconds: video.durationSeconds,
    title: video.title?.substring(0, 40),
    isShort,
    shortsListLength: shortsList.length,
    isFromChannel,
    hasNextShort,
    nextShortId: nextShortCandidate?.videoId,
    shortsList: shortsList.slice(0, 3).map(s => ({ id: s.videoId, dur: s.durationSeconds })),
  });

  const progress = duration > 0 ? (currentTime / duration) * 100 : 0;

  return createPortal(
    <div
      className="fixed inset-0"
      style={{ zIndex: 9999 }}
      onMouseMove={handleOverlayMove}
      onTouchStart={handleOverlayMove}
    >
      {/* Click overlay for play/pause */}
      <div
        className="absolute inset-0 cursor-pointer"
        style={{ zIndex: 10000 }}
        onPointerDown={handleOverlayPointerDown}
        onClick={handleOverlayClick}
      />

      {/* Close button - always visible */}
      <button
        onClick={(e) => { e.stopPropagation(); handleClose(); }}
        className="absolute top-4 left-4 bg-black/70 hover:bg-black/90 text-white p-3 rounded-full transition shadow-lg"
        style={{ zIndex: 10002, minWidth: '48px', minHeight: '48px' }}
      >
        <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>

      {/* Video title - top */}
      <div
        className={`absolute top-4 left-20 right-4 transition-opacity duration-300 ${showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        style={{ zIndex: 10001 }}
      >
        <h2 className="text-white font-semibold text-lg line-clamp-1" style={{ textShadow: '0 1px 3px rgba(0,0,0,0.8)' }}>{video.title}</h2>
        <p className="text-gray-300 text-sm" style={{ textShadow: '0 1px 2px rgba(0,0,0,0.8)' }}>{video.channelTitle}</p>
      </div>

      {/* Center play/pause indicator */}
      {showControls && !hasEnded && (
        <div
          className="absolute inset-0 flex items-center justify-center pointer-events-none"
          style={{ zIndex: 10001 }}
        >
          <div className="flex items-center gap-8">
            {/* Skip backward */}
            <button
              onClick={(e) => { e.stopPropagation(); skipBackward(); }}
              className="relative bg-black/50 hover:bg-black/70 text-white p-4 rounded-full transition pointer-events-auto"
            >
              <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12.066 11.2a1 1 0 000 1.6l5.334 4A1 1 0 0019 16V8a1 1 0 00-1.6-.8l-5.333 4zM4.066 11.2a1 1 0 000 1.6l5.334 4A1 1 0 0011 16V8a1 1 0 00-1.6-.8l-5.334 4z" />
              </svg>
              <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 text-xs font-bold">10</span>
            </button>

            {/* Play/Pause */}
            <button
              onClick={(e) => { e.stopPropagation(); togglePlayPause(); }}
              className="bg-black/50 hover:bg-black/70 text-white p-6 rounded-full transition pointer-events-auto"
            >
              {isPlaying ? (
                <svg className="w-12 h-12" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z" />
                </svg>
              ) : (
                <svg className="w-12 h-12" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M8 5v14l11-7z" />
                </svg>
              )}
            </button>

            {/* Skip forward */}
            <button
              onClick={(e) => { e.stopPropagation(); skipForward(); }}
              className="relative bg-black/50 hover:bg-black/70 text-white p-4 rounded-full transition pointer-events-auto"
            >
              <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11.933 12.8a1 1 0 000-1.6L6.6 7.2A1 1 0 005 8v8a1 1 0 001.6.8l5.333-4zM19.933 12.8a1 1 0 000-1.6l-5.333-4A1 1 0 0013 8v8a1 1 0 001.6.8l5.333-4z" />
              </svg>
              <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 text-xs font-bold">10</span>
            </button>
          </div>
        </div>
      )}

      {/* Bottom progress bar */}
      <div
        className={`absolute bottom-0 left-0 right-0 p-4 bg-gradient-to-t from-black/80 to-transparent transition-opacity duration-300 ${showControls || isScrubbing ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        style={{ zIndex: 10001 }}
      >
        {/* Time display */}
        <div className="flex items-center justify-between text-white text-sm mb-2 px-1">
          <span>{formatTime(currentTime)}</span>
          <span>{formatTime(duration)}</span>
        </div>

        {/* Progress bar */}
        <div
          className="h-8 bg-transparent rounded-full cursor-pointer relative flex items-center select-none"
          onPointerDown={handleScrubStart}
          onPointerMove={handleScrubMove}
          onPointerUp={handleScrubEnd}
          onPointerCancel={handleScrubCancel}
          onClick={(e) => e.stopPropagation()}
          style={{ touchAction: 'none' }}
          role="slider"
          aria-label="Video position"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration || 0)}
          aria-valuenow={Math.round(currentTime || 0)}
        >
          {/* Track background */}
          <div className="absolute inset-x-0 h-2 bg-white/30 rounded-full pointer-events-none" />
          {/* Filled progress */}
          <div
            className="absolute left-0 h-2 bg-accent-500 rounded-full pointer-events-none"
            style={{ width: `${progress}%` }}
          />
          {/* Scrubber thumb */}
          <div
            className={`absolute top-1/2 -translate-y-1/2 bg-white rounded-full shadow-lg pointer-events-none ${isScrubbing ? 'w-5 h-5' : 'w-4 h-4'}`}
            style={{ left: `calc(${progress}% - 8px)` }}
          />
        </div>
      </div>

      {/* End screen - show when video ends */}
      {hasEnded && (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center bg-black/95 px-4"
          style={{ zIndex: 10003 }}
        >
          {/* Show "Up Next" preview if there's a next short */}
          {hasNextShort && nextShortCandidate && (
            <div className="mb-6">
              <p className="text-gray-400 text-sm text-center mb-2">Up Next</p>
              <button
                onClick={handleNextShort}
                className="flex items-center gap-3 bg-white/10 hover:bg-white/20 rounded-xl p-3 transition group"
              >
                {nextShortCandidate.thumbnailUrl && (
                  <img
                    src={nextShortCandidate.thumbnailUrl}
                    alt={nextShortCandidate.title}
                    className="w-20 h-20 object-cover rounded-lg"
                    referrerPolicy="no-referrer"
                  />
                )}
                <div className="text-left max-w-[200px]">
                  <p className="text-white font-medium text-sm line-clamp-2">{nextShortCandidate.title}</p>
                  <p className="text-gray-400 text-xs mt-1">{nextShortCandidate.channelTitle}</p>
                </div>
                <div className="ml-2 bg-gradient-to-r from-purple-500 to-pink-500 rounded-full p-2 group-hover:scale-110 transition">
                  <svg className="w-5 h-5 text-white" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </div>
              </button>
            </div>
          )}

          {/* Current video info (smaller when next short preview is shown) */}
          {!hasNextShort && video.thumbnailUrl && (
            <img
              src={video.thumbnailUrl}
              alt={video.title}
              className="w-48 h-auto rounded-xl mb-4 opacity-70"
              referrerPolicy="no-referrer"
            />
          )}
          <p className={`text-white font-semibold mb-1 text-center ${hasNextShort ? 'text-base' : 'text-xl'}`}>
            {video.title}
          </p>
          <p className="text-gray-400 text-sm mb-6">{video.channelTitle}</p>

          <div className="flex flex-wrap justify-center gap-3">
            {/* Next Short button */}
            {hasNextShort && (
              <button
                onClick={handleNextShort}
                className="bg-gradient-to-r from-purple-500 to-pink-500 hover:from-purple-600 hover:to-pink-600 text-white px-6 py-3 rounded-full font-semibold transition flex items-center gap-2 shadow-lg"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                </svg>
                Play Next
              </button>
            )}
            <button
              onClick={handleReplay}
              className="bg-accent-500 hover:bg-accent-600 text-white px-6 py-3 rounded-full font-semibold transition flex items-center gap-2 shadow-lg"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              Watch Again
            </button>
            <button
              onClick={handleClose}
              className="bg-gray-700 hover:bg-gray-600 text-white px-6 py-3 rounded-full font-semibold transition shadow-lg"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* Loading state */}
      {!isReady && !loadFailed && (
        <div
          className="absolute inset-0 flex items-center justify-center bg-black"
          style={{ zIndex: 10003 }}
        >
          <div className="animate-spin rounded-full h-12 w-12 border-4 border-accent-500 border-t-transparent"></div>
        </div>
      )}

      {/* Couldn't load — say so in kid terms instead of spinning forever */}
      {loadFailed && (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center bg-black px-6 text-center"
          style={{ zIndex: 10004 }}
        >
          <div className="w-16 h-16 mb-4 bg-white/10 rounded-full flex items-center justify-center">
            <svg className="w-8 h-8 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M5.07 19h13.86c1.54 0 2.5-1.67 1.73-3L13.73 4a2 2 0 00-3.46 0L3.34 16c-.77 1.33.19 3 1.73 3z" />
            </svg>
          </div>
          {loadFailed === 'unreachable' ? (
            <>
              <p className="text-white font-semibold text-xl mb-2">This video can't play on this device right now.</p>
              <p className="text-gray-300 mb-6 max-w-sm">
                Ask a grown-up to open SafeTube's setup help.
              </p>
            </>
          ) : (
            <>
              <p className="text-white font-semibold text-xl mb-2">This video can't be played.</p>
              <p className="text-gray-300 mb-6 max-w-sm">
                The people who made it don't allow it to play outside YouTube. Try a different one.
              </p>
            </>
          )}
          <div className="flex flex-wrap justify-center gap-3">
            {loadFailed === 'unreachable' && (
              <button
                onClick={(e) => { e.stopPropagation(); setLoadAttempt(n => n + 1); }}
                className="bg-accent-500 hover:bg-accent-600 text-white px-6 py-3 rounded-full font-semibold transition shadow-lg"
              >
                Try again
              </button>
            )}
            <button
              onClick={(e) => { e.stopPropagation(); handleClose(); }}
              className="bg-gray-700 hover:bg-gray-600 text-white px-6 py-3 rounded-full font-semibold transition shadow-lg"
            >
              Done
            </button>
          </div>
        </div>
      )}

    </div>,
    document.body
  );
}
