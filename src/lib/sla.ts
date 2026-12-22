import "server-only";
import { db } from "@/lib/supabase/admin";
import { getSettings, lookbackSince, type Settings } from "@/lib/settings";
import { getTemplate, render, replySubject, templateVars } from "@/lib/templates";
import { sendReply } from "@/lib/mail/send";
import { todayBogota } from "@/lib/business-days";
import type { Ticket } from "@/lib/types";

export type SlaReport = { due: number; flagged: number };

/**
 * Tickets que ya cumplieron N días hábiles sin entrega y esperan que un agente
 * apruebe el correo de espera. Nada se envía sin aprobación humana.
 */
export async function waitQueue(limit = 200, cachedSettings?: Settings): Promise<Ticket[]> {
  const settings = cachedSettings ?? (await getSettings());
  const { data, error } = await db()
    .from("tickets")
    .select("*")
    .is("wait_sent_at", null)
    .is("delivered_at", null)
    .in("status", ["abierto", "en_proceso"])
    .lte("due_date", todayBogota())
    .eq("needs_attention", true) // el último mensaje es del cliente (si respondimos hace poco, no aplica)
    .gte("last_inbound_at", lookbackSince(settings.sla_lookback_days)) // conversaciones vivas, no histórico
    .order("due_date", { ascending: true })
    .limit(limit);
  if (error) throw error;
  const due = (data ?? []) as Ticket[];
  if (!due.length) return due;

  // Mismo solicitante con OTRO ticket entregado después de esta solicitud (escribió de nuevo con otro asunto):
  // ya recibió su voucher, no debe recibir correo de espera.
  const emails = [...new Set(due.map((t) => t.requester_email))];
  const { data: delivered } = await db()
    .from("tickets")
    .select("requester_email, delivered_at")
    .in("requester_email", emails)
    .not("delivered_at", "is", null);
  const lastDelivery = new Map<string, string>();
  for (const d of delivered ?? []) {
    const prev = lastDelivery.get(d.requester_email);
    if (!prev || d.delivered_at > prev) lastDelivery.set(d.requester_email, d.delivered_at);
  }
  return due.filter((t) => {
    const at = lastDelivery.get(t.requester_email);
    return !at || at < t.requested_at;
  });
}

/** Envía el correo de espera. Solo lo llama una acción de un agente autenticado. */
export async function sendWaitEmail(ticket: Ticket, agentEmail: string) {
  const [tpl, settings] = await Promise.all([getTemplate("espera"), getSettings()]);
  if (!tpl) throw new Error("Falta la plantilla 'espera'");

  // Reserva atómica: solo un proceso puede pasar wait_sent_at de null a now()
  const { data: claimed } = await db()
    .from("tickets")
    .update({ wait_sent_at: new Date().toISOString() })
    .eq("id", ticket.id)
    .is("wait_sent_at", null)
    .select("id");
  if (!claimed?.length) return false;

  try {
    const vars = templateVars(ticket, settings);
    await sendReply({
      ticket,
      subject: render(tpl.subject, vars) || replySubject(ticket.subject),
      body: render(tpl.body, vars),
      sentBy: agentEmail,
    });
    return true;
  } catch (e) {
    await db().from("tickets").update({ wait_sent_at: null }).eq("id", ticket.id);
    throw e;
  }
}

/** Cron diario: NO envía nada. Reporta cuántos tickets esperan aprobación de correo de espera. */
export async function runSla(): Promise<SlaReport> {
  const due = await waitQueue(1000);
  return { due: due.length, flagged: 0 };
}

function nameTokens(s: string | null): Set<string> {
  return new Set(
    (s ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length >= 3 && !["del", "las", "los"].includes(w)),
  );
}

/**
 * Posibles duplicados: otro ticket ENTREGADO después de la solicitud, de alguien con nombre parecido
 * (≥2 palabras en común) aunque use otro correo. Solo advierte; el agente decide.
 */
export async function possibleDuplicates(tickets: Ticket[]): Promise<Map<number, { id: number; name: string }>> {
  const out = new Map<number, { id: number; name: string }>();
  if (!tickets.length) return out;
  const minRequested = tickets.reduce((m, t) => (t.requested_at < m ? t.requested_at : m), tickets[0].requested_at);
  const { data } = await db()
    .from("tickets")
    .select("id, requester_name, requester_email, delivered_at")
    .not("delivered_at", "is", null)
    .gte("delivered_at", minRequested)
    .limit(5000);
  const delivered = (data ?? []).map((d) => ({ ...d, tokens: nameTokens(d.requester_name) }));
  for (const t of tickets) {
    const mine = nameTokens(t.requester_name);
    if (mine.size < 2) continue;
    const hit = delivered.find(
      (d) =>
        d.id !== t.id &&
        d.requester_email !== t.requester_email &&
        d.delivered_at >= t.requested_at &&
        [...mine].filter((w) => d.tokens.has(w)).length >= 2,
    );
    if (hit) out.set(t.id, { id: hit.id, name: hit.requester_name ?? hit.requester_email });
  }
  return out;
}
