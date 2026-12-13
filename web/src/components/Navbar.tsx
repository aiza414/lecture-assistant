"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { BookOpen, FolderKanban, LogOut, PlusCircle } from "lucide-react";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabase";

export function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const configured = isSupabaseConfigured();
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    if (!configured) return;
    const supabase = getSupabaseClient();
    let mounted = true;

    void supabase.auth.getSession().then(({ data: { session } }) => {
      if (!mounted) return;
      setUserEmail(session?.user?.email ?? null);
      if (!session && pathname !== "/login") {
        router.replace("/login");
      }
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setUserEmail(session?.user?.email ?? null);
      if (!session && pathname !== "/login") {
        router.replace("/login");
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [configured, pathname, router]);

  async function handleLogout() {
    if (!configured) return;
    setSigningOut(true);
    try {
      const supabase = getSupabaseClient();
      await supabase.auth.signOut();
      setUserEmail(null);
      router.replace("/login");
    } finally {
      setSigningOut(false);
    }
  }

  const navLinkClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition ${
      active
        ? "bg-blue-600 text-white shadow-sm"
        : "text-slate-700 hover:bg-slate-100 hover:text-slate-900"
    }`;

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <Link href="/" className="flex items-center gap-2.5 text-slate-900">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white">
            <BookOpen className="h-5 w-5" />
          </span>
          <div>
            <div className="text-base font-bold leading-tight">Lecture Assistant</div>
            <div className="text-xs text-slate-500">Notes · Glossary · Quiz</div>
          </div>
        </Link>

        {userEmail && (
          <nav className="flex flex-wrap items-center gap-2">
            <Link href="/" className={navLinkClass(pathname === "/")}>
              <PlusCircle className="h-4 w-4" />
              <span>New Lecture</span>
            </Link>
            <Link href="/library" className={navLinkClass(pathname.startsWith("/library"))}>
              <FolderKanban className="h-4 w-4" />
              <span>Library</span>
            </Link>
            <div className="ml-1 flex items-center gap-2 border-l border-slate-200 pl-3">
              <span className="max-w-[180px] truncate text-xs font-medium text-slate-600">
                {userEmail}
              </span>
              <button
                type="button"
                disabled={signingOut}
                onClick={() => void handleLogout()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Log out</span>
              </button>
            </div>
          </nav>
        )}
      </div>
    </header>
  );
}
