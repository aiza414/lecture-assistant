import { AlertTriangle } from "lucide-react";

export function SupabaseNotice() {
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-5 text-amber-950">
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
        <div className="space-y-1.5 text-sm">
          <p className="font-semibold">Supabase environment variables are not configured</p>
          <p className="text-amber-900">
            Set <code className="rounded bg-amber-100 px-1.5 py-0.5">NEXT_PUBLIC_SUPABASE_URL</code> and{" "}
            <code className="rounded bg-amber-100 px-1.5 py-0.5">NEXT_PUBLIC_SUPABASE_ANON_KEY</code> in{" "}
            <code className="rounded bg-amber-100 px-1.5 py-0.5">web/.env.local</code> (or Vercel project settings)
            and run <code className="rounded bg-amber-100 px-1.5 py-0.5">supabase/schema.sql</code> in the Supabase
            SQL Editor.
          </p>
        </div>
      </div>
    </div>
  );
}
