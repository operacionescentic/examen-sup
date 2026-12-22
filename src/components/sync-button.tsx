"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { syncNow } from "@/app/(app)/actions";

const MAX_ROUNDS = 5;

export function SyncButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function handleSync() {
    setPending(true);
    setMsg(null);
    let totalInserted = 0;
    let remaining = 0;
    let error: string | undefined;

    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const r = await syncNow();
        if (!r.ok) {
          error = r.error;
          break;
        }
        const batchInserted = r.report.reduce((n, x) => n + x.inserted, 0);
        totalInserted += batchInserted;
        remaining = r.report.reduce((n, x) => n + Math.max(0, x.remaining), 0);
        error = r.report.find((x) => x.error)?.error;

        if (error || remaining === 0) break;
        setMsg(`Descargando… ${totalInserted} nuevo(s), faltan ${remaining}`);
      }
      router.refresh();
      if (error) {
        setMsg(totalInserted > 0 ? `${totalInserted} nuevo(s) · Error: ${error}` : `Error: ${error}`);
      } else if (remaining > 0) {
        setMsg(`${totalInserted} correo(s) nuevo(s) · faltan ${remaining} (pulsa de nuevo)`);
      } else {
        setMsg(`${totalInserted} correo(s) nuevo(s)`);
      }
    } catch (e) {
      setMsg(`Error: ${e instanceof Error ? e.message : "No se pudo sincronizar"}`);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex items-center gap-2">
      {msg && <span className="text-xs text-slate-500">{msg}</span>}
      <button className="btn" disabled={pending} onClick={handleSync}>
        {pending ? "Sincronizando…" : "↻ Sincronizar"}
      </button>
    </div>
  );
}
