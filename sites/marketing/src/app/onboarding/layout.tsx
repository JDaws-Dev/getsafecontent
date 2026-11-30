import type { Metadata } from "next";
import { redirect } from "next/navigation";

// The page itself is a client component, so its title lives here.
export const metadata: Metadata = {
  title: "Set up your family",
  description: "Set up Safe Family for your kids in a few minutes.",
  robots: { index: false, follow: false },
};

// /onboarding is retired as a destination (2026-11-29): its SafeStudy step
// rendered nothing (no form, no Continue/Skip), so new parents got stuck.
// Everyone goes to the family dashboard instead; old links and bookmarks land
// there too. The onboarding page code is kept (page.tsx), just not reachable.
// To bring it back, return `children` here again.
export default function Layout() {
  redirect("/dashboard/family");
}
