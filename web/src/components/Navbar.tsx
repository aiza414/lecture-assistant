"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookOpen, FolderKanban, PlusCircle } from "lucide-react";

export function Navbar() {
  const pathname = usePathname();

  const navLinkClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition ${
      active
        ? "bg-blue-600 text-white shadow-sm"
        : "text-slate-700 hover:bg-slate-100 hover:text-slate-900"
    }`;

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
        <Link href="/" className="flex items-center gap-2.5 text-slate-900">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white">
            <BookOpen className="h-5 w-5" />
          </span>
          <div>
            <div className="text-base font-bold leading-tight">Lecture Assistant</div>
            <div className="text-xs text-slate-500">Notes · Glossary · Quiz</div>
          </div>
        </Link>

        <nav className="flex items-center gap-2">
          <Link href="/" className={navLinkClass(pathname === "/")}>
            <PlusCircle className="h-4 w-4" />
            <span>New Lecture</span>
          </Link>
          <Link href="/library" className={navLinkClass(pathname.startsWith("/library"))}>
            <FolderKanban className="h-4 w-4" />
            <span>Library</span>
          </Link>
        </nav>
      </div>
    </header>
  );
}
