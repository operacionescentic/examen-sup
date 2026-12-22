import Link from "next/link";
import { countByFilter, FILTERS, listTickets, SORTS, type FilterKey, type SortKey } from "@/lib/tickets";
import { getSettings } from "@/lib/settings";
import { businessDaysBetween, toBogotaDate, todayBogota } from "@/lib/business-days";
import { SentimentBadge, SlaBadge, StatusBadge, SuperGraveBadge } from "@/components/badges";
import { SyncButton } from "@/components/sync-button";
import { WaitApproval } from "@/components/wait-approval";
import { getTemplate } from "@/lib/templates";
import { possibleDuplicates } from "@/lib/sla";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PAGE = 50;
const MIN_DAYS = [5, 10, 15, 20, 30, 60];

function fmtDate(iso: string) {
  return new Date(iso).toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default async function Inbox({ searchParams }: PageProps<"/">) {
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim() : "";
  // Al buscar se recorren todos los tickets: un ticket entregado no debe "desaparecer" de la búsqueda
  const filter = (q ? "todos" : typeof sp.f === "string" && sp.f in FILTERS ? sp.f : "atencion") as FilterKey;
  const page = Math.max(1, Number(sp.p) || 1);
  const sort = (typeof sp.o === "string" && sp.o in SORTS ? sp.o : "reciente") as SortKey;
  const minDays = Math.max(0, Math.floor(Number(sp.min) || 0));
  // Parámetros de orden/días que se conservan al cambiar de vista o de página
  const keep: Record<string, string> = {
    ...(sort !== "reciente" ? { o: sort } : {}),
    ...(minDays ? { min: String(minDays) } : {}),
  };

  const settings = await getSettings();
  const [{ tickets, count }, counts] = await Promise.all([
    listTickets({ filter, q, limit: PAGE, offset: (page - 1) * PAGE, settings, sort, minDays }),
    countByFilter(settings),
  ]);
  const today = todayBogota();
  const dupes = filter === "espera_pendiente" ? await possibleDuplicates(tickets) : new Map<number, { id: number; name: string }>();
  const href = (p: Record<string, string | number>) =>
    "/?" + new URLSearchParams({ f: filter, ...(q ? { q } : {}), ...keep, ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])) });

  return (
    <div className="grid gap-6 md:grid-cols-[220px_minmax(0,1fr)]">
      <aside className="space-y-1">
        {(Object.keys(FILTERS) as FilterKey[]).map((k) => (
          <Link
            key={k}
            href={"/?" + new URLSearchParams({ f: k, ...keep })}
            className={`flex items-center justify-between rounded-md px-3 py-2 text-sm ${
              k === filter ? "bg-slate-900 text-white" : "hover:bg-white"
            }`}
          >
            <span>{FILTERS[k]}</span>
            <span className={k === filter ? "text-slate-300" : "text-slate-400"}>{counts[k]}</span>
          </Link>
        ))}
      </aside>

      <section className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <form className="flex min-w-0 flex-1 gap-2">
            <input type="hidden" name="f" value={filter} />
            <input key={q} name="q" defaultValue={q} placeholder="Buscar por email, nombre, asunto, contenido o #ticket" className="input" />
            <select key={`o-${sort}`} name="o" defaultValue={sort} className="input w-auto" title="Ordenar">
              {(Object.keys(SORTS) as SortKey[]).map((k) => (
                <option key={k} value={k}>
                  {SORTS[k]}
                </option>
              ))}
            </select>
            <select key={`m-${minDays}`} name="min" defaultValue={String(minDays)} className="input w-auto" title="Días hábiles desde la solicitud">
              <option value="0">Cualquier antigüedad</option>
              {MIN_DAYS.map((d) => (
                <option key={d} value={d}>
                  Más de {d} días hábiles
                </option>
              ))}
              {minDays > 0 && !MIN_DAYS.includes(minDays) && <option value={minDays}>Más de {minDays} días hábiles</option>}
            </select>
            <button className="btn">Aplicar</button>
          </form>
          <a
            href={"/api/export?" + new URLSearchParams({ f: filter, ...(q ? { q } : {}), ...keep })}
            className="btn"
            download
            title={`Descargar en Excel: ${FILTERS[filter]}`}
          >
            Descargar Excel
          </a>
          <SyncButton />
        </div>

        {filter === "espera_pendiente" ? (
          <WaitApproval
            skipAngry={settings.sla_skip_angry}
            preview={(await getTemplate("espera"))?.body ?? "(falta la plantilla 'espera')"}
            rows={tickets.map((t) => ({
              id: t.id,
              name: t.requester_name ?? t.requester_email,
              email: t.requester_email,
              subject: t.subject,
              due: t.due_date,
              elapsed: businessDaysBetween(toBogotaDate(new Date(t.requested_at)), today),
              angry: t.sentiment !== "neutral",
              duplicateOf: dupes.get(t.id) ?? null,
            }))}
          />
        ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500">
              <tr>
                <th className="px-3 py-2">#</th>
                <th className="px-3 py-2">Solicitante / asunto</th>
                <th className="px-3 py-2">Estado</th>
                <th className="px-3 py-2">
                  <Link href={href({ o: sort === "mas_dias" ? "menos_dias" : "mas_dias", p: 1 })} title="Ordenar por días">
                    Días {sort === "mas_dias" ? "↓" : sort === "menos_dias" ? "↑" : "↕"}
                  </Link>
                </th>
                <th className="px-3 py-2">Último</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {tickets.map((t) => {
                const elapsed = businessDaysBetween(toBogotaDate(new Date(t.requested_at)), today);
                return (
                  <tr key={t.id} className={`hover:bg-slate-50 ${t.needs_attention ? "font-medium" : "text-slate-600"}`}>
                    <td className="px-3 py-2 text-slate-400">
                      <Link href={`/tickets/${t.id}`}>{t.id}</Link>
                    </td>
                    <td className="w-full max-w-0 px-3 py-2">
                      <Link href={`/tickets/${t.id}`} className="block min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          {t.needs_attention && <span className="h-2 w-2 shrink-0 rounded-full bg-blue-500" />}
                          <span className="min-w-0 truncate">{t.requester_name ?? t.requester_email}</span>
                          <SuperGraveBadge intent={t.intent} />
                          <SentimentBadge sentiment={t.sentiment} />
                        </div>
                        <div className="truncate text-xs text-slate-500">{t.subject || "(sin asunto)"}</div>
                        {t.ai_summary && <div className="truncate text-xs italic text-slate-400">{t.ai_summary}</div>}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <StatusBadge status={t.status} />
                      {t.wait_sent_at && <div className="mt-1 text-xs text-slate-400">espera enviada</div>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <SlaBadge elapsed={elapsed} total={settings.sla_business_days} delivered={!!t.delivered_at} />
                      {t.needs_attention && t.last_inbound_at && t.status !== "cerrado" && (
                        <div className="mt-1 text-xs text-slate-400">
                          {businessDaysBetween(toBogotaDate(new Date(t.last_inbound_at)), today)} d sin respuesta
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs text-slate-500">{fmtDate(t.last_message_at)}</td>
                  </tr>
                );
              })}
              {tickets.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-10 text-center text-slate-400">
                    Sin tickets en esta vista
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        )}

        {count > PAGE && (
          <div className="flex items-center justify-end gap-2 text-sm">
            {page > 1 && <Link className="btn" href={href({ p: page - 1 })}>← Anterior</Link>}
            <span className="text-slate-500">
              Página {page} de {Math.ceil(count / PAGE)}
            </span>
            {page * PAGE < count && <Link className="btn" href={href({ p: page + 1 })}>Siguiente →</Link>}
          </div>
        )}
      </section>
    </div>
  );
}
