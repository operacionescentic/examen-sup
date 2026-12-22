import "server-only";
import { db } from "@/lib/supabase/admin";
import { addBusinessDays, nextDay, subBusinessDays, todayBogota } from "@/lib/business-days";
import { waitQueue } from "@/lib/sla";
import { getSettings, lookbackSince, type Settings } from "@/lib/settings";
import { addressVariants } from "@/lib/mail/sync";
import type { Attachment, Message, ReplySuggestion, Ticket } from "@/lib/types";

export const FILTERS = {
  atencion: "Necesitan atención",
  super_graves: "🚨 Super graves",
  molestos: "Molestos",
  por_vencer: "Por vencer (≤2 días hábiles)",
  vencidos: "Vencidos",
  abiertos: "Abiertos",
  entregados: "Entregados",
  cerrados: "Cerrados",
  por_revisar: "Importados sin revisar",
  espera_pendiente: "Correo de espera por aprobar",
  todos: "Todos",
} as const;
export type FilterKey = keyof typeof FILTERS;

export const SORTS = {
  reciente: "Actividad más reciente",
  antiguo: "Actividad más antigua",
  mas_dias: "Más días desde la solicitud",
  menos_dias: "Menos días desde la solicitud",
  sin_respuesta: "Más tiempo esperando respuesta",
  vence: "Vence primero",
} as const;
export type SortKey = keyof typeof SORTS;

export type ListOptions = {
  filter?: FilterKey;
  q?: string;
  limit?: number;
  offset?: number;
  settings?: Settings;
  sort?: SortKey;
  /** Solo solicitudes con al menos N días hábiles transcurridos. */
  minDays?: number;
};

export async function listTickets({
  filter = "atencion",
  q,
  limit = 50,
  offset = 0,
  settings: cachedSettings,
  sort = "reciente",
  minDays,
}: ListOptions = {}) {
  const today = todayBogota();
  const settings = cachedSettings ?? (await getSettings());
  const since = lookbackSince(settings.sla_lookback_days); // el histórico no cuenta como vencido
  let query = db().from("tickets").select("*", { count: "exact" });

  const active = ["abierto", "en_proceso"];
  switch (filter) {
    case "atencion":
      query = query.eq("needs_attention", true).neq("status", "cerrado");
      break;
    case "super_graves":
      query = query.eq("intent", "reclamo_legal").neq("status", "cerrado");
      break;
    case "molestos":
      // Solo casos vivos: entregados con mensaje posterior siguen en "atención", no aquí
      query = query.neq("sentiment", "neutral").eq("needs_attention", true).in("status", active);
      break;
    case "por_vencer":
      query = query
        .in("status", active)
        .is("delivered_at", null)
        .gt("due_date", today)
        .gte("last_message_at", since)
        .lte("due_date", addBusinessDays(today, 2));
      break;
    case "vencidos":
      query = query.in("status", active).is("delivered_at", null).lte("due_date", today).gte("last_message_at", since);
      break;
    case "abiertos":
      query = query.in("status", active);
      break;
    case "entregados":
      query = query.eq("status", "entregado");
      break;
    case "cerrados":
      query = query.eq("status", "cerrado");
      break;
    case "espera_pendiente": {
      const ids = (await waitQueue(1000, settings)).map((t) => t.id);
      query = query.in("id", ids.length ? ids : [0]);
      break;
    }
    case "por_revisar":
      query = query.eq("imported", true).is("triaged_at", null);
      break;
  }

  if (minDays && minDays > 0) {
    // requested_at antes de la medianoche (Bogotá) siguiente al día límite
    query = query.lt("requested_at", `${nextDay(subBusinessDays(today, minDays))}T00:00:00-05:00`);
  }

  if (q?.trim()) {
    const term = q.trim().replace(/[%,()]/g, " ");
    const asId = Number(term.replace(/^#/, ""));
    if (Number.isInteger(asId) && asId > 0) {
      query = query.eq("id", asId);
    } else {
      // Busca en tickets + texto completo de mensajes
      const { data: hits } = await db()
        .from("messages")
        .select("ticket_id")
        .textSearch("search", term, { type: "websearch", config: "spanish" })
        .not("ticket_id", "is", null) // los huérfanos no tienen ticket que mostrar
        .limit(200);
      const ids = new Set((hits ?? []).map((h) => h.ticket_id as number));
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(term)) {
        // Dirección de correo: también tickets donde aparece como remitente, destinatario o copia
        // (p.ej. respondimos a usuario@latam.empresa.com en un ticket de usuario@empresa.com)
        const { exact } = addressVariants(term);
        const list = `{${exact.map((e) => `"${e}"`).join(",")}}`;
        const { data: byAddr } = await db()
          .from("messages")
          .select("ticket_id")
          .or(`from_email.in.(${exact.map((e) => `"${e}"`).join(",")}),to_emails.ov.${list},cc_emails.ov.${list}`)
          .not("ticket_id", "is", null)
          .limit(200);
        for (const h of byAddr ?? []) ids.add(h.ticket_id as number);
      }
      const orParts = [`requester_email.ilike.%${term}%`, `requester_name.ilike.%${term}%`, `subject.ilike.%${term}%`];
      if (ids.size) orParts.push(`id.in.(${[...ids].join(",")})`);
      query = query.or(orParts.join(","));
    }
  }

  switch (sort) {
    case "antiguo":
      query = query.order("last_message_at", { ascending: true });
      break;
    case "mas_dias":
      query = query.order("requested_at", { ascending: true });
      break;
    case "menos_dias":
      query = query.order("requested_at", { ascending: false });
      break;
    case "sin_respuesta":
      // Primero los que esperan respuesta, del último correo del cliente más viejo al más nuevo
      query = query
        .order("needs_attention", { ascending: false })
        .order("last_inbound_at", { ascending: true, nullsFirst: false });
      break;
    case "vence":
      query = query.order("due_date", { ascending: true });
      break;
    default:
      query = query.order("last_message_at", { ascending: false });
  }
  const { data, count, error } = await query
    .order("id", { ascending: false }) // desempate estable para la paginación
    .range(offset, offset + limit - 1);
  if (error) throw error;
  return { tickets: (data ?? []) as Ticket[], count: count ?? 0 };
}

export async function countByFilter(cachedSettings?: Settings): Promise<Record<FilterKey, number>> {
  const settings = cachedSettings ?? (await getSettings());
  const keys = Object.keys(FILTERS) as FilterKey[];
  const entries = await Promise.all(
    keys.map(async (k) => [k, (await listTickets({ filter: k, limit: 1, settings })).count] as const),
  );
  return Object.fromEntries(entries) as Record<FilterKey, number>;
}

export async function getTicketDetail(id: number) {
  const [{ data: ticket }, { data: messages }, { data: suggestions }] = await Promise.all([
    db().from("tickets").select("*").eq("id", id).maybeSingle(),
    db().from("messages").select("*").eq("ticket_id", id).order("sent_at", { ascending: true }),
    db().from("reply_suggestions").select("*").eq("ticket_id", id).order("created_at", { ascending: false }).limit(5),
  ]);
  if (!ticket) return null;
  const msgIds = (messages ?? []).map((m) => m.id as number);
  const { data: attachments } = msgIds.length
    ? await db().from("attachments").select("*").in("message_id", msgIds)
    : { data: [] };
  return {
    ticket: ticket as Ticket,
    messages: (messages ?? []) as Message[],
    attachments: (attachments ?? []) as Attachment[],
    suggestions: (suggestions ?? []) as ReplySuggestion[],
  };
}

export async function updateTicket(id: number, patch: Partial<Ticket>, actor: string, action: string) {
  const { error } = await db().from("tickets").update(patch).eq("id", id);
  if (error) throw error;
  await db().from("audit_log").insert({ ticket_id: id, actor, action, details: patch });
}
