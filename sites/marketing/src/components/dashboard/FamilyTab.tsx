"use client";

/**
 * Family tab on the one dashboard — universal settings, set once here and
 * applied by every app: the children (name, age, colour, PIN), "pause
 * everything", whether they can send requests, allowed hours, plus the
 * family's timezone and who gets concern alerts.
 */

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { DeviceCheckCard } from "./DeviceCheckCard";
import { squarePhoto } from "@/lib/squarePhoto";

// Daily screen time choices, in minutes (0 = no limit).
const LIMITS = [0, 30, 45, 60, 90, 120, 180, 240];
const fmtMinutes = (m: number) => (m === 0 ? "No limit" : m < 60 ? `${m} min` : m % 60 === 0 ? `${m / 60} hr` : `${Math.floor(m / 60)} hr ${m % 60} min`);

const COLORS = ["#F0603A", "#7C4DE0", "#3AA06B", "#2F6BF0", "#F2A413", "#E0457B", "#0EA5A4"];

export function FamilyTab() {
  const kids = useQuery(api.kids.listMine, {});
  const confirmStatus = useQuery(api.emailConfirm.status, {});
  const resendConfirm = useMutation(api.emailConfirm.resend);
  const [resendNote, setResendNote] = useState("");
  const settings = useQuery(api.familySettings.getMine, {});
  const createKid = useMutation(api.kids.create);
  const updateKid = useMutation(api.kids.update);
  const setPin = useMutation(api.kids.setPin);
  const archiveKid = useMutation(api.kids.archive);
  const photoUploadUrl = useMutation(api.kids.generatePhotoUploadUrl);
  const setKidPhoto = useMutation(api.kids.setPhoto);
  const [photoBusy, setPhotoBusy] = useState<Id<"kids"> | null>(null);

  // Pick → shrink to a square → upload → attach. Every app shows it next sync.
  const uploadPhoto = (kidId: Id<"kids">, file: File | undefined) => {
    if (!file) return;
    setPhotoBusy(kidId);
    run(async () => {
      const blob = await squarePhoto(file);
      const url = await photoUploadUrl({});
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "image/jpeg" }, body: blob });
      if (!res.ok) throw new Error("That photo didn't upload. Please try again.");
      const { storageId } = await res.json();
      const out = await setKidPhoto({ kidId, storageId });
      if (!out.ok) throw new Error(out.error);
    }).finally(() => setPhotoBusy(null));
  };
  const updateSettings = useMutation(api.familySettings.updateMine);
  const quietAlerts = useQuery(api.inactivityAlerts.listMine, {});
  const setQuietSnooze = useMutation(api.inactivityAlerts.setSnooze);
  const screenTime = useQuery(api.parentScreenTime.listMine, {});
  const setScreenTime = useMutation(api.parentScreenTime.setMine);

  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newAge, setNewAge] = useState("");
  const [newPin, setNewPin] = useState("");
  const [pinEditing, setPinEditing] = useState<Id<"kids"> | null>(null);
  const [pinDraft, setPinDraft] = useState("");
  const [emailsDraft, setEmailsDraft] = useState<string | null>(null);

  // Remember the family's timezone from this browser, once.
  useEffect(() => {
    if (settings && !settings.timezone) {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) updateSettings({ timezone: tz }).catch(() => {});
    }
  }, [settings, updateSettings]);

  // Email links land on #check-device / #quiet-alerts; the sections render
  // after the data loads, so scroll once they exist.
  const loaded = kids !== undefined && settings !== undefined;
  useEffect(() => {
    if (!loaded || typeof window === "undefined" || !window.location.hash) return;
    const el = document.getElementById(window.location.hash.slice(1));
    if (el) setTimeout(() => el.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  }, [loaded]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try { await fn(); } catch (e) { setError(String((e as Error).message || e).replace(/^.*Uncaught Error: /, "")); }
  };

  const emailsValue = useMemo(() => emailsDraft ?? (settings?.alertEmails ?? []).join(", "), [emailsDraft, settings?.alertEmails]);

  if (kids === undefined || settings === undefined) {
    return <div className="text-navy/50 text-sm">Loading your family…</div>;
  }

  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <div>
        <h1 className="text-2xl sm:text-3xl font-bold text-navy">Your family</h1>
        <p className="text-navy/60 mt-1">Set things once here. SafeTunes, SafeTube and SafeStudy pick them up the next time your kid opens them.</p>
      </div>

      {confirmStatus?.pending && (
        <div className="rounded-2xl bg-amber-50 border border-amber-200 px-5 py-4 text-sm text-amber-900">
          <p className="font-semibold text-base mb-1">Confirm your email so your kids can sign in</p>
          <p>
            We sent a link to {confirmStatus.email ?? "your email"}. Until you click it, your kids can&apos;t sign in to
            SafeTunes, SafeTube or SafeStudy. You can set everything up meanwhile.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              onClick={async () => {
                setResendNote("");
                try {
                  const r = await resendConfirm({});
                  setResendNote(r.ok ? "Sent. Check your inbox and spam folder." : r.error);
                } catch {
                  setResendNote("Couldn't send just now. Try again in a minute.");
                }
              }}
              className="rounded-full bg-amber-900 text-white px-4 py-2 font-medium"
            >
              Send the link again
            </button>
            {resendNote && <span>{resendNote}</span>}
          </div>
        </div>
      )}

      {error && <div className="rounded-xl bg-red-50 border border-red-200 text-red-800 text-sm px-4 py-3">{error}</div>}

      {/* Kids */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold text-navy">Kids</h2>
          {!adding && (
            <button onClick={() => setAdding(true)} className="h-10 rounded-full bg-navy text-white dark:text-cream text-sm font-semibold px-4">Add a child</button>
          )}
        </div>

        {adding && (
          <form
            onSubmit={(e) => { e.preventDefault(); run(async () => { await createKid({ name: newName, age: newAge ? Number(newAge) : undefined, pin: newPin || undefined, color: COLORS[kids.length % COLORS.length] }); setNewName(""); setNewAge(""); setNewPin(""); setAdding(false); }); }}
            className="rounded-2xl bg-white border border-navy/10 p-5 grid grid-cols-1 sm:grid-cols-[1fr_100px_120px_auto_auto] gap-3 items-end"
          >
            <label className="text-sm font-semibold text-navy">Name<input value={newName} onChange={(e) => setNewName(e.target.value)} className="mt-1 w-full h-11 rounded-xl border border-navy/15 px-3" placeholder="First name" autoFocus /></label>
            <label className="text-sm font-semibold text-navy">Age<input value={newAge} onChange={(e) => setNewAge(e.target.value.replace(/\D/g, "").slice(0, 2))} inputMode="numeric" className="mt-1 w-full h-11 rounded-xl border border-navy/15 px-3" placeholder="10" /></label>
            <label className="text-sm font-semibold text-navy">PIN (optional)<input value={newPin} onChange={(e) => setNewPin(e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" className="mt-1 w-full h-11 rounded-xl border border-navy/15 px-3 font-mono tracking-widest" placeholder="4 digits" /></label>
            <button type="submit" disabled={!newName.trim()} className="h-11 rounded-full bg-navy text-white dark:text-cream text-sm font-semibold px-5 disabled:opacity-40">Save</button>
            <button type="button" onClick={() => setAdding(false)} className="h-11 rounded-full border border-navy/15 text-sm font-semibold px-4 text-navy/70">Cancel</button>
          </form>
        )}

        {kids.length === 0 && !adding && (
          <div className="rounded-2xl border border-dashed border-navy/20 p-8 text-center text-navy/60">
            No children yet. Add one and every app will know about them.
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {kids.map((k) => (
            <div key={k._id} className="rounded-2xl bg-white border border-navy/10 p-5 flex flex-col gap-4 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <label className="relative shrink-0 cursor-pointer" title={k.photoUrl ? `Change ${k.name}'s photo` : `Add a photo of ${k.name}`}>
                    <input type="file" accept="image/*" className="sr-only" onChange={(e) => { uploadPhoto(k._id, e.target.files?.[0]); e.target.value = ""; }} />
                    {k.photoUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={k.photoUrl} alt={k.name} className="w-14 h-14 rounded-full object-cover" />
                    ) : (
                      <span className="w-14 h-14 rounded-full flex items-center justify-center text-white font-bold text-xl" style={{ background: k.color || "#7C4DE0" }}>{k.name.charAt(0).toUpperCase()}</span>
                    )}
                    <span className="absolute -bottom-0.5 -right-0.5 w-6 h-6 rounded-full bg-white border border-navy/15 flex items-center justify-center text-navy/70" aria-hidden="true">
                      {photoBusy === k._id ? (
                        <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" strokeOpacity="0.25" /><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" /></svg>
                      ) : (
                        <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>
                      )}
                    </span>
                    <span className="sr-only">{k.photoUrl ? "Change photo" : "Add photo"}</span>
                  </label>
                  <div>
                    <div className="font-bold text-navy">{k.name}</div>
                    <div className="text-xs text-navy/60">{k.age ? `Age ${k.age} · ` : ""}{k.hasPin ? "PIN on" : "No PIN"}</div>
                  </div>
                </div>
                <label className={`inline-flex min-h-10 items-center gap-2 text-sm font-semibold cursor-pointer ${k.paused ? "text-red-700" : "text-navy/70"}`}>
                  <input type="checkbox" checked={!!k.paused} onChange={(e) => run(() => updateKid({ kidId: k._id, paused: e.target.checked }))} className="w-5 h-5 accent-[#E88B6A]" />
                  {k.paused ? "Paused everywhere" : "Pause everything"}
                </label>
              </div>

              <div className="flex flex-col gap-3 text-sm">
                <label className="inline-flex min-h-10 items-center gap-2 text-navy/80 cursor-pointer">
                  <input type="checkbox" checked={k.requestsEnabled !== false} onChange={(e) => run(() => updateKid({ kidId: k._id, requestsEnabled: e.target.checked }))} className="w-5 h-5 accent-[#E88B6A]" />
                  Can ask for new songs, videos and channels
                </label>
                {/* One daily allowance across all three apps — the same setting
                    as "One limit for all apps" inside each app. */}
                {(() => {
                  const st = screenTime?.find((r) => r.kidId === k._id);
                  const current = st?.limitMinutes ?? 0;
                  const options = LIMITS.includes(current) ? LIMITS : [...LIMITS, current].sort((a, b) => a - b);
                  return (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-navy/80">
                      <label htmlFor={`limit-${k._id}`} className="whitespace-nowrap">Daily screen time</label>
                      <select
                        id={`limit-${k._id}`}
                        value={current}
                        disabled={screenTime === undefined}
                        onChange={(e) => run(() => setScreenTime({ kidId: k._id, dailyLimitMinutes: Number(e.target.value) }))}
                        className="h-10 min-w-0 flex-1 basis-40 rounded-lg border border-navy/15 bg-white px-2 text-navy"
                      >
                        {options.map((m) => (
                          <option key={m} value={m}>{m === 0 ? "No limit" : `${fmtMinutes(m)} a day, all apps`}</option>
                        ))}
                      </select>
                      {st && st.usedMinutes > 0 && (
                        <span className="basis-full text-xs text-navy/55">Used today: {fmtMinutes(st.usedMinutes)}{current ? ` of ${fmtMinutes(current)}` : ""}</span>
                      )}
                    </div>
                  );
                })()}
                {/* Hours: label on its own, then the two times side by side. Each
                    input may shrink (min-w-0) so the row always stays inside the
                    card, from a 390px phone to two cards side by side. */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-navy/80">
                  <span className="whitespace-nowrap">Allowed hours</span>
                  <div className="flex items-center gap-2 min-w-0 flex-1 basis-56">
                    <input type="time" aria-label="Allowed from" value={k.allowedStartTime ?? ""} onChange={(e) => run(() => updateKid({ kidId: k._id, allowedStartTime: e.target.value || null }))} className="h-10 min-w-0 flex-1 rounded-lg border border-navy/15 px-2" />
                    <span className="shrink-0 text-navy/50">to</span>
                    <input type="time" aria-label="Allowed until" value={k.allowedEndTime ?? ""} onChange={(e) => run(() => updateKid({ kidId: k._id, allowedEndTime: e.target.value || null }))} className="h-10 min-w-0 flex-1 rounded-lg border border-navy/15 px-2" />
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-x-4 pt-2 border-t border-navy/10">
                {pinEditing === k._id ? (
                  <form onSubmit={(e) => { e.preventDefault(); run(async () => { await setPin({ kidId: k._id, pin: pinDraft }); setPinEditing(null); setPinDraft(""); }); }} className="flex items-center gap-2">
                    <input value={pinDraft} onChange={(e) => setPinDraft(e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" autoFocus placeholder="4 digits" className="h-10 w-24 rounded-lg border border-navy/15 px-2 font-mono tracking-widest" />
                    <button type="submit" className="h-10 rounded-full bg-navy text-white dark:text-cream text-xs font-semibold px-3 whitespace-nowrap">{pinDraft ? "Set PIN" : "Remove PIN"}</button>
                    <button type="button" onClick={() => { setPinEditing(null); setPinDraft(""); }} className="h-10 px-1 text-xs text-navy/60">Cancel</button>
                  </form>
                ) : (
                  <button onClick={() => setPinEditing(k._id)} className="h-10 text-sm font-semibold text-navy/70 hover:text-navy">{k.hasPin ? "Change PIN" : "Set a PIN"}</button>
                )}
                <div className="flex items-center gap-4">
                  {k.photoUrl && (
                    <button onClick={() => { if (confirm(`Remove ${k.name}'s photo?`)) run(() => setKidPhoto({ kidId: k._id, storageId: null })); }} className="h-10 text-sm font-semibold text-navy/70 hover:text-navy">Remove photo</button>
                  )}
                  <button onClick={() => { const next = prompt(`What should ${k.name} be called in every app?`, k.name)?.trim(); if (next && next !== k.name) run(() => updateKid({ kidId: k._id, name: next })); }} className="h-10 text-sm font-semibold text-navy/70 hover:text-navy">Rename</button>
                  <button onClick={() => { if (confirm(`Remove ${k.name} from your family? Their history stays, but they'll disappear from every app.`)) run(() => archiveKid({ kidId: k._id })); }} className="h-10 text-sm text-red-700/70 hover:text-red-700">Remove</button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Device check */}
      <section id="check-device" className="space-y-4 scroll-mt-4">
        <h2 className="text-lg font-bold text-navy">Devices</h2>
        <DeviceCheckCard />
      </section>

      {/* Quiet-days alerts */}
      <section id="quiet-alerts" className="space-y-4 scroll-mt-4">
        <h2 className="text-lg font-bold text-navy">Quiet-days alerts</h2>
        <div className="rounded-2xl bg-white border border-navy/10 p-5 text-sm space-y-4">
          <p className="text-navy/60">
            If a child who normally uses SafeTube or SafeTunes most days suddenly stops, we email you once. Often it&rsquo;s
            nothing, but sometimes it means a device can reach regular YouTube or another app directly. Emails go to the
            addresses under Concern alerts below.
          </p>
          {kids.length === 0 ? (
            <div className="text-navy/50">Add a child to turn these on.</div>
          ) : (
            <ul className="divide-y divide-navy/5">
              {kids.map((k) => {
                const q = quietAlerts?.find((a) => a.kidId === k._id);
                const until = q?.snoozedUntil ? new Date(q.snoozedUntil).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;
                return (
                  <li key={k._id} className="py-3 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold text-navy">{k.name}</div>
                      <div className="text-navy/60">
                        {until ? `Paused until ${until}` : "On"}
                        {q?.lastAlert && ` · Last alert: ${q.lastAlert.app}, ${q.lastAlert.silentDays} quiet days${q.lastAlert.resolved ? " (back since)" : ""}`}
                      </div>
                    </div>
                    {until ? (
                      <button onClick={() => run(() => setQuietSnooze({ kidId: k._id, days: 0 }))} className="rounded-full border border-navy/15 text-navy font-semibold px-4 py-2">Turn back on</button>
                    ) : (
                      <button onClick={() => run(() => setQuietSnooze({ kidId: k._id, days: 14 }))} className="rounded-full border border-navy/15 text-navy/80 font-semibold px-4 py-2">Pause for 2 weeks</button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {/* Family-wide */}
      <section className="space-y-4">
        <h2 className="text-lg font-bold text-navy">Family settings</h2>
        <div className="rounded-2xl bg-white border border-navy/10 p-5 grid grid-cols-1 md:grid-cols-2 gap-5 text-sm">
          <div>
            <div className="font-semibold text-navy">Family code</div>
            <div className="font-mono text-2xl font-bold tracking-widest text-navy mt-1">{settings?.familyCode ?? "—"}</div>
            <div className="text-navy/60 mt-1">The same code in every app. Kids enter it once at getsafefamily.com/play.</div>
          </div>
          <div>
            <div className="font-semibold text-navy">Timezone</div>
            <div className="text-navy mt-1">{settings?.timezone ?? "Detecting…"}</div>
            <div className="text-navy/60 mt-1">Allowed hours and daily limits use this clock in every app.</div>
          </div>
          <div className="md:col-span-2">
            <label className="font-semibold text-navy">Concern alerts go to
              <input
                value={emailsValue}
                onChange={(e) => setEmailsDraft(e.target.value)}
                onBlur={() => { if (emailsDraft !== null) run(async () => { await updateSettings({ alertEmails: emailsDraft.split(",").map((s) => s.trim()).filter(Boolean) }); setEmailsDraft(null); }); }}
                className="mt-1 w-full h-11 rounded-xl border border-navy/15 px-3"
                placeholder="you@example.com, partner@example.com"
              />
            </label>
            <div className="text-navy/60 mt-1">Comma-separated. Used by SafeStudy when a search or chat raises a concern, and for quiet-days alerts.</div>
          </div>
        </div>
      </section>
    </div>
  );
}
