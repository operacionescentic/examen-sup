import "server-only";
import type { ImapFlow } from "imapflow";
import { env } from "@/lib/env";
import { db } from "@/lib/supabase/admin";
import {
  defaultGmailFilter,
  gmailConfigured,
  resolveGmailAllMailbox,
  resolveSentMailbox,
  withImap,
  type Account,
} from "@/lib/mail/imap";
import { normalizeSubject, parseEmail, safeStorageFilename, type ParsedEmail } from "@/lib/mail/parse";
import { addBusinessDays, toBogotaDate } from "@/lib/business-days";
import { getSettings } from "@/lib/settings";
import { isBlockedSender, looksLikeBulkMail, parseBlockList } from "@/lib/mail/filters";

const THREAD_WINDOW_DAYS = 90;
const FETCH_CHUNK = 10;

export type SyncReport = {
  source: string;
  fetched: number;
  inserted: number;
  newTickets: number;
  skipped: number;
  remaining: number;
  error?: string;
};

export type SyncOptions = {
  /** Tiempo máximo total en ms. */
  budgetMs?: number;
  /** Máximo de mensajes por carpeta en esta ejecución. */
  maxPerMailbox?: number;
  /** Para logs del script de importación. */
  onProgress?: (r: SyncReport) => void;
};

type Ctx = { deadline: number; slaDays: number; own: Set<string>; blocked: string[] };

// ---------------------------------------------------------------------------
// Hilos
// ---------------------------------------------------------------------------

async function findTicketByReferences(p: ParsedEmail): Promise<number | null> {
  const refs = [p.inReplyTo, ...p.references].filter(Boolean) as string[];
  if (!refs.length) return null;
  const { data } = await db()
    .from("messages")
    .select("ticket_id")
    .in("message_id", refs.slice(-30))
    .not("ticket_id", "is", null)
    .limit(1);
  return (data?.[0]?.ticket_id as number | undefined) ?? null;
}

/**
 * Direcciones equivalentes del mismo usuario en subdominios de la misma organización:
 * afperdomo1@latam.stefanini.com ↔ afperdomo1@stefanini.com. Devuelve las variantes exactas
 * y un patrón ilike para subdominios del dominio base.
 */
export function addressVariants(email: string): { exact: string[]; pattern: string | null } {
  const lower = email.trim().toLowerCase();
  const [local, domain] = lower.split("@");
  if (!local || !domain) return { exact: [lower], pattern: null };
  const labels = domain.split(".");
  // Conserva el dominio registrable: 2 etiquetas (stefanini.com) o 3 con TLD compuesto (centicsas.com.co)
  const min = /\.(com|net|org|edu|gov|co|mil)\.[a-z]{2}$/.test(domain) ? 3 : 2;
  const exact = new Set([lower]);
  for (let i = 1; labels.length - i >= min; i++) exact.add(`${local}@${labels.slice(i).join(".")}`);
  const base = labels.slice(Math.max(0, labels.length - min)).join(".");
  // Proveedores públicos (gmail.com, hotmail.com…) no tienen subdominios de usuario: basta la dirección exacta
  if (labels.length === min && /^(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|msn)\./.test(domain)) {
    return { exact: [...exact], pattern: null };
  }
  const esc = (x: string) => x.replace(/[\\%_]/g, (c) => `\\${c}`);
  return { exact: [...exact], pattern: `${esc(local)}@%.${esc(base)}` };
}

/** Filtro PostgREST: requester_email es alguna variante de la dirección. */
function requesterFilter(email: string) {
  const { exact, pattern } = addressVariants(email);
  const parts = [`requester_email.in.(${exact.map((e) => `"${e}"`).join(",")})`];
  if (pattern) parts.push(`requester_email.ilike.${pattern}`);
  return parts.join(",");
}

/** Mismo solicitante + mismo asunto normalizado, cerca en el tiempo (relativo a la fecha del correo). */
async function findTicketBySubject(email: string, subject: string, at: Date): Promise<number | null> {
  const norm = normalizeSubject(subject);
  if (!norm) return null;
  const from = new Date(at.getTime() - THREAD_WINDOW_DAYS * 86400000).toISOString();
  const to = new Date(at.getTime() + THREAD_WINDOW_DAYS * 86400000).toISOString();
  const { data } = await db()
    .from("tickets")
    .select("id")
    .or(requesterFilter(email))
    .eq("normalized_subject", norm)
    .gte("last_message_at", from)
    .lte("requested_at", to)
    .order("last_message_at", { ascending: false })
    .limit(1);
  return (data?.[0]?.id as number | undefined) ?? null;
}

/**
 * Correo NUESTRO que no responde a un hilo (asunto nuevo, a veces otra dirección del mismo cliente):
 * se asocia al ticket vigente más reciente de ese destinatario. Primero los pendientes, luego entregados.
 */
async function findOpenTicketByRecipient(email: string, at: Date): Promise<number | null> {
  const from = new Date(at.getTime() - THREAD_WINDOW_DAYS * 86400000).toISOString();
  for (const statuses of [["abierto", "en_proceso"], ["entregado"]]) {
    const { data } = await db()
      .from("tickets")
      .select("id")
      .or(requesterFilter(email))
      .in("status", statuses)
      .lte("requested_at", at.toISOString())
      .gte("last_message_at", from)
      .order("last_message_at", { ascending: false })
      .limit(1);
    const id = data?.[0]?.id as number | undefined;
    if (id) return id;
  }
  return null;
}

/** Destinatario externo real de un correo nuestro (ni propio, ni interno, ni de sistema). */
function externalRecipient(emails: string[], own: Set<string>): string | undefined {
  const internal = env.internalDomains();
  return emails
    .map((e) => e.toLowerCase())
    .find((e) => {
      const domain = e.split("@")[1] ?? "";
      return (
        !own.has(e) &&
        !internal.some((d) => domain === d || domain.endsWith(`.${d}`)) &&
        !/(^|\.)google\.com$|googlemail\.com$/.test(domain) &&
        !/(^|\.)bounces\./.test(domain) &&
        !/^(no-?reply|noreply|mailer-daemon|postmaster|bounce([+-].*)?|bounces([+-].*)?)@/.test(e)
      );
    });
}

/** Ticket para un correo saliente: hilo por cabeceras → mismo asunto → ticket vigente del destinatario. */
async function ticketForOutbound(
  refs: { inReplyTo: string | null; references: string[] },
  to: string[],
  subject: string,
  at: Date,
  own: Set<string>,
): Promise<number | null> {
  const ids = [refs.inReplyTo, ...refs.references].filter(Boolean) as string[];
  if (ids.length) {
    const { data } = await db()
      .from("messages")
      .select("ticket_id")
      .in("message_id", ids.slice(-30))
      .not("ticket_id", "is", null)
      .limit(1);
    const hit = data?.[0]?.ticket_id as number | undefined;
    if (hit) return hit;
  }
  const recipient = externalRecipient(to, own);
  if (!recipient) return null;
  return (await findTicketBySubject(recipient, subject, at)) ?? (await findOpenTicketByRecipient(recipient, at));
}

// ---------------------------------------------------------------------------
// Persistencia
// ---------------------------------------------------------------------------

function isHistoric(p: ParsedEmail) {
  return p.date.getTime() < Date.now() - env.historicDays() * 86400000;
}

async function storeAttachments(ticketId: number | null, messageDbId: number, p: ParsedEmail) {
  const keepFiles = !isHistoric(p) || env.backfillAttachments();
  for (const a of p.attachments) {
    let path: string | null = null;
    if (keepFiles) {
      const safe = safeStorageFilename(a.filename);
      path = `${ticketId ?? "huerfanos"}/${messageDbId}/${safe}`;
      const up = await db().storage.from("attachments").upload(path, a.content, {
        contentType: a.contentType,
        upsert: true,
      });
      if (up.error) {
        console.error("Error subiendo adjunto", path, up.error.message);
        path = null;
      }
    }
    await db().from("attachments").insert({
      message_id: messageDbId,
      filename: a.filename,
      content_type: a.contentType,
      size_bytes: a.size,
      storage_path: path,
    });
  }
}

async function insertMessage(
  ticketId: number | null,
  direction: "in" | "out",
  p: ParsedEmail,
  source: string,
  uid: number,
) {
  const historic = isHistoric(p);
  const { data, error } = await db()
    .from("messages")
    .insert({
      ticket_id: ticketId,
      direction,
      message_id: p.messageId,
      in_reply_to: p.inReplyTo,
      references_ids: p.references,
      from_email: p.from.email,
      from_name: p.from.name,
      to_emails: p.to.map((a) => a.email),
      cc_emails: p.cc.map((a) => a.email),
      subject: p.subject,
      text_body: p.text,
      html_body: null, // no se guarda: ~30 KB/correo y la app muestra texto (el HTML ya se convirtió a text_body)
      sent_at: p.date.toISOString(),
      mailbox: source,
      imap_uid: uid,
      is_auto: p.isAuto,
      sent_by: direction === "out" ? (source.startsWith("gmail") ? "gmail" : "webmail") : null,
      // Salientes, automáticos e históricos no se clasifican uno a uno (los históricos van por triage)
      classified_at: direction === "out" || p.isAuto || historic ? new Date().toISOString() : null,
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return null; // duplicado (mismo Message-ID desde otra fuente)
    throw error;
  }
  return data.id as number;
}

/** Recalcula fechas y banderas del ticket a partir de sus mensajes (necesario cuando llegan fuera de orden). */
export async function recomputeTicket(ticketId: number, slaDays: number) {
  const [{ data: t }, { data: msgs }] = await Promise.all([
    db().from("tickets").select("requested_at, wait_sent_at, status, imported, triaged_at").eq("id", ticketId).single(),
    db()
      .from("messages")
      .select("direction, sent_at, is_auto")
      .eq("ticket_id", ticketId)
      .order("sent_at", { ascending: true }),
  ]);
  if (!t || !msgs?.length) return;
  const human = msgs.filter((m) => !m.is_auto);
  const firstIn = human.find((m) => m.direction === "in");
  const lastIn = [...human].reverse().find((m) => m.direction === "in");
  const last = human.at(-1) ?? msgs.at(-1)!;
  const requestedAt = (firstIn?.sent_at as string | undefined) ?? (t.requested_at as string);

  const patch: Record<string, unknown> = {
    requested_at: requestedAt,
    last_message_at: msgs.at(-1)!.sent_at,
    last_inbound_at: lastIn?.sent_at ?? null,
  };
  if (!t.wait_sent_at) patch.due_date = addBusinessDays(toBogotaDate(new Date(requestedAt)), slaDays);
  if (t.status !== "cerrado") patch.needs_attention = last.direction === "in";
  if (t.status === "abierto" || t.status === "en_proceso") {
    // Importados sin triage: estado provisional según quién habló último
    if (t.imported && !t.triaged_at) patch.status = last.direction === "out" ? "en_proceso" : "abierto";
  }
  await db().from("tickets").update(patch).eq("id", ticketId);
}

async function ingest(p: ParsedEmail, source: string, uid: number, ctx: Ctx) {
  const outbound = ctx.own.has(p.from.email);
  const historic = isHistoric(p);

  if (outbound) {
    // Respuesta nuestra: al hilo existente o al ticket vigente del destinatario (aunque el asunto o
    // el subdominio cambien); si no hay ninguno, queda huérfana y ticketsFromOrphans la convierte en ticket
    const ticketId = await ticketForOutbound(
      p,
      [...p.to, ...p.cc].map((a) => a.email),
      p.subject,
      p.date,
      ctx.own,
    );
    const msgId = await insertMessage(ticketId, "out", p, source, uid);
    if (!msgId) return { inserted: false, newTicket: false, ticketId };
    await storeAttachments(ticketId, msgId, p);
    if (ticketId) await recomputeTicket(ticketId, ctx.slaDays);
    return { inserted: true, newTicket: false, ticketId };
  }

  // Remitente bloqueado (publicidad conocida): no se guarda ni crea ticket
  if (isBlockedSender(p.from.email, ctx.blocked)) return { inserted: false, newTicket: false, ticketId: null };

  let ticketId = (await findTicketByReferences(p)) ?? (await findTicketBySubject(p.from.email, p.subject, p.date));
  let newTicket = false;

  if (!ticketId) {
    if (p.isAuto) return { inserted: false, newTicket: false, ticketId: null }; // rebotes/autorespuestas sueltas
    // Publicidad (texto de baja de suscripción y no es una solicitud): no abre ticket
    if (looksLikeBulkMail(p.text)) return { inserted: false, newTicket: false, ticketId: null };
    const { data, error } = await db()
      .from("tickets")
      .insert({
        requester_email: p.from.email,
        requester_name: p.from.name,
        subject: p.subject,
        normalized_subject: normalizeSubject(p.subject),
        requested_at: p.date.toISOString(),
        due_date: addBusinessDays(toBogotaDate(p.date), ctx.slaDays),
        last_message_at: p.date.toISOString(),
        last_inbound_at: p.date.toISOString(),
        imported: historic,
      })
      .select("id")
      .single();
    if (error) throw error;
    ticketId = data.id as number;
    newTicket = true;
  }

  const msgId = await insertMessage(ticketId, "in", p, source, uid);
  if (!msgId) return { inserted: false, newTicket, ticketId };
  await storeAttachments(ticketId, msgId, p);

  if (!newTicket && !p.isAuto && !historic) {
    // Correo nuevo en vivo sobre un ticket existente: reabre si estaba cerrado/entregado
    const { data: t } = await db().from("tickets").select("status").eq("id", ticketId).single();
    // Cerrado → se reabre. Entregado sigue entregado (recompute marca needs_attention).
    if (t && t.status === "cerrado") {
      await db().from("tickets").update({ status: "en_proceso", closed_at: null }).eq("id", ticketId);
    }
  }
  await recomputeTicket(ticketId, ctx.slaDays);
  return { inserted: true, newTicket, ticketId };
}

/** Intenta enlazar respuestas huérfanas a su ticket (cuando el original llegó después). */
export async function relinkOrphans(slaDays: number, limit = 200) {
  const { data } = await db()
    .from("messages")
    .select("id, in_reply_to, references_ids, to_emails, cc_emails, subject, sent_at")
    .is("ticket_id", null)
    .order("created_at", { ascending: false }) // los más nuevos primero: los irrecuperables no bloquean
    .limit(limit);
  const own = new Set(env.ownAddresses());
  let linked = 0;
  for (const m of data ?? []) {
    const recipients = [...(m.to_emails ?? []), ...(m.cc_emails ?? [])];
    const hasRefs = !!(m.in_reply_to || (m.references_ids as string[] | null)?.length);
    if (!hasRefs && !externalRecipient(recipients, own)) continue;
    const ticketId = await ticketForOutbound(
      { inReplyTo: m.in_reply_to, references: m.references_ids ?? [] },
      recipients,
      m.subject,
      new Date(m.sent_at),
      own,
    );
    if (ticketId) {
      await db().from("messages").update({ ticket_id: ticketId }).eq("id", m.id);
      await recomputeTicket(ticketId, slaDays);
      linked++;
    }
  }
  return linked;
}

/**
 * Correos que NOSOTROS iniciamos (p.ej. "Programación examen") y que siguen sin ticket
 * tras re-enlazar: se convierte en ticket con el destinatario como solicitante.
 * Solo huérfanos con más de 1 hora (Gmail "Todos" trae recibidos y enviados en orden, así que el
 * original ya debería estar). Se ignoran destinatarios internos y direcciones de sistema.
 */
export async function ticketsFromOrphans(slaDays: number, limit = 1000) {
  const own = new Set(env.ownAddresses());
  const blocked = parseBlockList((await getSettings()).blocked_senders);
  const cutoff = new Date(Date.now() - 3600_000).toISOString();
  const { data } = await db()
    .from("messages")
    .select("id, to_emails, cc_emails, subject, sent_at")
    .is("ticket_id", null)
    .eq("direction", "out")
    .eq("is_auto", false) // autorespuestas nuestras (p.ej. a notificaciones) no abren ticket
    .lt("sent_at", cutoff)
    // Los más nuevos primero: los huérfanos irrecuperables (internos) no bloquean la cola
    .order("sent_at", { ascending: false })
    .limit(limit);

  let created = 0;
  let linked = 0;
  for (const m of data ?? []) {
    const to = externalRecipient([...((m.to_emails as string[]) ?? []), ...((m.cc_emails as string[]) ?? [])], own);
    if (!to || isBlockedSender(to, blocked)) continue;
    const at = new Date(m.sent_at as string);
    let ticketId = (await findTicketBySubject(to, m.subject as string, at)) ?? (await findOpenTicketByRecipient(to, at));
    if (!ticketId) {
      const historic = at.getTime() < Date.now() - env.historicDays() * 86400000;
      const { data: t, error } = await db()
        .from("tickets")
        .insert({
          requester_email: to,
          subject: m.subject,
          normalized_subject: normalizeSubject(m.subject as string),
          status: "en_proceso",
          needs_attention: false,
          requested_at: at.toISOString(),
          due_date: addBusinessDays(toBogotaDate(at), slaDays),
          last_message_at: at.toISOString(),
          imported: historic,
        })
        .select("id")
        .single();
      if (error) throw error;
      ticketId = t.id as number;
      created++;
    } else {
      linked++;
    }
    await db().from("messages").update({ ticket_id: ticketId }).eq("id", m.id);
    await recomputeTicket(ticketId, slaDays);
  }
  return { created, linked };
}

// ---------------------------------------------------------------------------
// Sincronización por carpeta
// ---------------------------------------------------------------------------

type Source = { key: string; account: Account; resolve: (c: ImapFlow) => Promise<string>; gmraw?: string };

function sources(): Source[] {
  const list: Source[] = [];
  // Gmail primero: contiene recibidos + enviados en orden cronológico (menos huérfanos)
  if (gmailConfigured()) {
    const filter = defaultGmailFilter();
    list.push({ key: "gmail", account: "gmail", resolve: resolveGmailAllMailbox, gmraw: filter || undefined });
  }
  list.push({ key: "cpanel:inbox", account: "cpanel", resolve: async () => env.imapInbox() });
  list.push({ key: "cpanel:sent", account: "cpanel", resolve: resolveSentMailbox });
  return list;
}

async function syncSource(client: ImapFlow, src: Source, ctx: Ctx, opts: SyncOptions): Promise<SyncReport> {
  const report: SyncReport = { source: src.key, fetched: 0, inserted: 0, newTickets: 0, skipped: 0, remaining: 0 };
  const mailbox = await src.resolve(client);
  const stateKey = `${src.key}:${mailbox}`;
  const lock = await client.getMailboxLock(mailbox);
  try {
    const box = client.mailbox;
    if (!box) throw new Error(`No se pudo abrir ${mailbox}`);
    const uidValidity = Number(box.uidValidity);

    const { data: state } = await db().from("sync_state").select("*").eq("mailbox", stateKey).maybeSingle();
    const sameValidity = state && Number(state.uid_validity) === uidValidity;
    const lastUid = sameValidity ? Number(state.last_uid) : 0;

    const query: Record<string, unknown> = lastUid > 0 ? { uid: `${lastUid + 1}:*` } : {};
    if (lastUid === 0 && env.initialSyncDays() > 0) {
      query.since = new Date(Date.now() - env.initialSyncDays() * 86400000);
    }
    if (lastUid === 0 && !query.since) query.all = true;
    if (src.gmraw) query.gmraw = src.gmraw;

    const found = ((await client.search(query, { uid: true })) || []).filter((u) => u > lastUid).sort((a, b) => a - b);
    const max = opts.maxPerMailbox ?? 40;
    const batch = found.slice(0, max);
    report.remaining = found.length;

    const saveCursor = async (uid: number) => {
      const { error } = await db().from("sync_state").upsert({
        mailbox: stateKey,
        uid_validity: uidValidity,
        last_uid: uid,
        last_run_at: new Date().toISOString(),
        last_error: null,
      });
      if (error) throw new Error(`Error guardando sync_state: ${error.message}`);
    };

    for (let i = 0; i < batch.length; i += FETCH_CHUNK) {
      if (Date.now() > ctx.deadline) break;
      const chunk = batch.slice(i, i + FETCH_CHUNK);
      // Descarga el bloque completo primero (no se pueden mezclar comandos IMAP dentro de fetch)
      const downloaded: { uid: number; source: Buffer }[] = [];
      for await (const msg of client.fetch(chunk.join(","), { source: true, uid: true }, { uid: true })) {
        if (msg.source) downloaded.push({ uid: msg.uid, source: msg.source });
      }
      downloaded.sort((a, b) => a.uid - b.uid);

      let processedUid: number | null = null;
      let timedOut = false;
      for (const { uid, source } of downloaded) {
        if (Date.now() > ctx.deadline) {
          timedOut = true;
          break;
        }
        report.fetched++;
        const parsed = await parseEmail(source, `${stateKey}-${uidValidity}-${uid}`);
        const { data: exists } = await db().from("messages").select("id").eq("message_id", parsed.messageId).maybeSingle();
        if (exists) {
          report.skipped++;
        } else {
          const r = await ingest(parsed, src.key, uid, ctx);
          if (r.inserted) report.inserted++;
          else report.skipped++;
          if (r.newTicket) report.newTickets++;
        }
        report.remaining--;
        processedUid = uid;
      }
      // Avanza el cursor hasta lo realmente procesado; si completó el bloque, incluye UIDs vacíos/expungidos del rango
      if (!timedOut) await saveCursor(chunk.at(-1)!);
      else if (processedUid !== null) await saveCursor(processedUid);
      opts.onProgress?.(report);
      if (timedOut) break;
    }
    if (batch.length === 0) await saveCursor(lastUid);
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
    await db()
      .from("sync_state")
      .upsert({ mailbox: stateKey, last_error: report.error, last_run_at: new Date().toISOString() }, { onConflict: "mailbox" });
  } finally {
    lock.release();
  }
  return report;
}

/** Sincroniza todas las fuentes (Gmail si está configurado, INBOX y Enviados de cPanel). */
export async function syncAll(opts: SyncOptions = {}): Promise<SyncReport[]> {
  const settings = await getSettings();
  const ctx: Ctx = {
    deadline: Date.now() + (opts.budgetMs ?? 45_000),
    slaDays: settings.sla_business_days,
    own: new Set(env.ownAddresses()),
    blocked: parseBlockList(settings.blocked_senders),
  };
  const reports: SyncReport[] = [];
  const byAccount = new Map<Account, Source[]>();
  for (const s of sources()) byAccount.set(s.account, [...(byAccount.get(s.account) ?? []), s]);

  for (const [account, list] of byAccount) {
    if (Date.now() > ctx.deadline) {
      for (const src of list) {
        reports.push({ source: src.key, fetched: 0, inserted: 0, newTickets: 0, skipped: 0, remaining: 1 });
      }
      continue;
    }
    try {
      await withImap(async (client) => {
        for (const src of list) {
          if (Date.now() > ctx.deadline) {
            reports.push({ source: src.key, fetched: 0, inserted: 0, newTickets: 0, skipped: 0, remaining: 1 });
            continue;
          }
          reports.push(await syncSource(client, src, ctx, opts));
        }
      }, account);
    } catch (e) {
      reports.push({
        source: account,
        fetched: 0,
        inserted: 0,
        newTickets: 0,
        skipped: 0,
        remaining: 0,
        error: `Conexión ${account}: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  await relinkOrphans(ctx.slaDays);
  if (Date.now() < ctx.deadline) await ticketsFromOrphans(ctx.slaDays, 50);
  await db().rpc("auto_triage_rules"); // reglas deterministas (código de voucher, newsletters, automáticos)
  return reports;
}
