"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMutation } from "convex/react";
import { api } from "../../../convex/_generated/api";

// The link in the confirmation email lands here (see convex/emailConfirm.ts).
function Confirm() {
  const search = useSearchParams();
  const confirm = useMutation(api.emailConfirm.confirm);
  const [state, setState] = useState<"working" | "ok" | "used" | "expired" | "bad">("working");
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const token = search.get("token") || "";
    confirm({ token })
      .then((r) => setState(r.ok ? "ok" : (r.reason as "used" | "expired" | "bad")))
      .catch(() => setState("bad"));
  }, [search, confirm]);

  const body = {
    working: { title: "Confirming...", text: "One moment." },
    ok: { title: "Email confirmed", text: "Thanks. Your kids can now sign in to SafeTunes, SafeTube and SafeStudy at getsafefamily.com/play." },
    used: { title: "This link was already used", text: "If you confirmed already, you're all set. Otherwise, sign in and use the newest link we sent, or ask for a new one from your dashboard." },
    expired: { title: "This link has expired", text: "Sign in and ask for a new link from your dashboard." },
    bad: { title: "This link doesn't work", text: "Make sure you used the whole link from the email, or sign in and ask for a new one from your dashboard." },
  }[state];

  return (
    <main className="min-h-[70vh] flex items-center justify-center px-4 py-16 bg-cream">
      <div className="max-w-md w-full rounded-3xl bg-white border border-navy/10 p-8 text-center shadow-sm">
        <h1 className="font-display text-2xl text-navy mb-3">{body.title}</h1>
        <p className="text-navy/70 mb-6">{body.text}</p>
        {state !== "working" && (
          <Link href="/dashboard/family" className="btn-peach inline-flex px-6 py-3 font-medium">
            Go to your dashboard
          </Link>
        )}
      </div>
    </main>
  );
}

export default function ConfirmEmailPage() {
  return (
    <Suspense fallback={null}>
      <Confirm />
    </Suspense>
  );
}
