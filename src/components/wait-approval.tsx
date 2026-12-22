"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { sendWaitBulkAction } from "@/app/(app)/actions";

type Row = {
  id: number;
  name: string;
  email: string;
  subject: string;
  due: string;
  elapsed: number;
  angry: boolean;
  duplicateOf: { id: number; name: string } | null;
};

export function WaitApproval({ rows, skipAngry, preview }: { rows: Row[]; skipAngry: boolean; preview: string }) {
  const [selected, setSelected] = useState<Set<number>>(
    () => new Set(rows.filter((r) => !(skipAngry && r.angry) && !r.duplicateOf).slice(0, 20).map((r) => r.id)),
  );
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  const toggle = (id: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else if (n.size < 20) n.add(id);
      return n;
    });

  return (
    <div className="space-y-3">
      <div className="card space-y-2 p-4 text-sm">
        <p>
          Estos tickets cumplieron el plazo sin entrega. <strong>Nada se envía sin su aprobación.</strong> Seleccione (máx. 20
          por envío) y confirme.
        </p>
        <details className="text-xs text-slate-500">
          <summary className="cursor-pointer">Ver plantilla “espera”</summary>
          <pre className="mt-2 whitespace-pre-wrap rounded bg-slate-50 p-2 [overflow-wrap:anywhere]">{preview}</pre>
          <Link href="/ajustes" className="underline">Editar plantilla</Link>
        </details>
        <div className="flex items-center gap-3">
          <button
            className="btn-primary"
            disabled={pending || selected.size === 0}
            onClick={() => {
              const list = rows.filter((r) => selected.has(r.id));
              const ok = confirm(
                `¿Enviar el correo de espera a ${list.length} solicitante(s)?\n\n` +
                  list.map((r) => `#${r.id} ${r.email}`).join("\n"),
              );
              if (!ok) return;
              start(async () => {
                const r = await sendWaitBulkAction([...selected]);
                setMsg(`Enviados ${r.sent} · omitidos ${r.skipped}${r.errors.length ? ` · errores: ${r.errors.join("; ")}` : ""}`);
                setSelected(new Set());
              });
            }}
          >
            {pending ? "Enviando…" : `Aprobar y enviar (${selected.size})`}
          </button>
          {msg && <span className="text-xs text-slate-600">{msg}</span>}
        </div>
      </div>

      <div className="card divide-y">
        {rows.map((r) => (
          <label key={r.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-slate-50">
            <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} />
            <span className="w-12 text-slate-400">#{r.id}</span>
            <span className="flex-1">
              {r.name} <span className="text-xs text-slate-400">&lt;{r.email}&gt;</span>
              {r.angry && <span className="badge ml-2 bg-orange-100 text-orange-800">molesto: revisar antes</span>}
              {r.duplicateOf && (
                <Link
                  href={`/tickets/${r.duplicateOf.id}`}
                  className="badge ml-2 bg-violet-100 text-violet-800"
                  onClick={(e) => e.stopPropagation()}
                >
                  posible duplicado: #{r.duplicateOf.id} {r.duplicateOf.name} ya entregado
                </Link>
              )}
              <span className="block truncate text-xs text-slate-500">{r.subject}</span>
            </span>
            <span className="text-xs text-slate-500">
              {r.elapsed} días háb. · venció {r.due}
            </span>
            <Link href={`/tickets/${r.id}`} className="btn text-xs" onClick={(e) => e.stopPropagation()}>
              Ver
            </Link>
          </label>
        ))}
        {rows.length === 0 && <p className="p-6 text-center text-sm text-slate-400">No hay correos de espera por aprobar</p>}
      </div>
    </div>
  );
}
