import { type NextRequest } from "next/server";
import ExcelJS from "exceljs";
import { getAgent } from "@/lib/auth";
import { FILTERS, listTickets, SORTS, type FilterKey, type SortKey } from "@/lib/tickets";
import { businessDaysBetween, toBogotaDate, todayBogota } from "@/lib/business-days";
import { getSettings } from "@/lib/settings";
import { SENTIMENT_LABEL, STATUS_LABEL } from "@/lib/types";

export const runtime = "nodejs";

const MAX_ROWS = 5000;

function bogota(iso: string | null): Date | null {
  if (!iso) return null;
  // Excel no maneja zonas horarias: se escribe la hora local de Bogotá (UTC-5)
  return new Date(new Date(iso).getTime() - 5 * 3600 * 1000);
}

/**
 * Descarga en Excel la vista actual del buzón.
 * GET /api/export?f=molestos|vencidos|...&o=orden&min=dias&q=busqueda
 */
export async function GET(req: NextRequest) {
  const agent = await getAgent();
  if (!agent) return new Response("no autorizado", { status: 401 });

  const sp = req.nextUrl.searchParams;
  const q = sp.get("q")?.trim() ?? "";
  const f = sp.get("f") ?? "";
  const filter = (q ? "todos" : f in FILTERS ? f : "atencion") as FilterKey;
  const o = sp.get("o") ?? "";
  const sort = (o in SORTS ? o : "mas_dias") as SortKey;
  const minDays = Math.max(0, Math.floor(Number(sp.get("min")) || 0));

  const settings = await getSettings();
  const { tickets } = await listTickets({ filter, q, limit: MAX_ROWS, offset: 0, settings, sort, minDays });
  const today = todayBogota();
  const origin = req.nextUrl.origin;

  const wb = new ExcelJS.Workbook();
  wb.creator = "Helpdesk exámenes CENTIC";
  wb.created = new Date();
  const ws = wb.addWorksheet(FILTERS[filter].replace(/[^\p{L}\p{N} ()≤-]/gu, "").trim().slice(0, 31) || "Tickets", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  ws.columns = [
    { header: "Ticket", key: "id", width: 9 },
    { header: "Solicitante", key: "name", width: 28 },
    { header: "Correo", key: "email", width: 32 },
    { header: "Asunto", key: "subject", width: 45 },
    { header: "Estado", key: "status", width: 12 },
    { header: "Sentimiento", key: "sentiment", width: 13 },
    { header: "Tipo", key: "intent", width: 17 },
    { header: "Fecha solicitud", key: "requested", width: 17, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Días hábiles desde solicitud", key: "elapsed", width: 14 },
    { header: "Fecha límite", key: "due", width: 12, style: { numFmt: "yyyy-mm-dd" } },
    { header: "Último mensaje del cliente", key: "lastIn", width: 17, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Días hábiles sin respuesta", key: "noReply", width: 14 },
    { header: "Correo de espera", key: "wait", width: 17, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Fecha entrega", key: "delivered", width: 17, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: "Resumen", key: "summary", width: 70 },
    { header: "Enlace", key: "link", width: 12 },
  ];

  for (const t of tickets) {
    const row = ws.addRow({
      id: t.id,
      name: t.requester_name ?? "",
      email: t.requester_email,
      subject: t.subject,
      status: STATUS_LABEL[t.status] ?? t.status,
      sentiment: SENTIMENT_LABEL[t.sentiment] ?? t.sentiment,
      intent: (t.intent ?? "").replace(/_/g, " "),
      requested: bogota(t.requested_at),
      elapsed: businessDaysBetween(toBogotaDate(new Date(t.requested_at)), today),
      due: t.due_date ? new Date(`${t.due_date}T00:00:00Z`) : null,
      lastIn: bogota(t.last_inbound_at),
      noReply:
        t.needs_attention && t.last_inbound_at
          ? businessDaysBetween(toBogotaDate(new Date(t.last_inbound_at)), today)
          : null,
      wait: bogota(t.wait_sent_at),
      delivered: bogota(t.delivered_at),
      summary: t.ai_summary ?? "",
      link: { text: "Abrir", hyperlink: `${origin}/tickets/${t.id}` },
    });
    row.getCell("summary").alignment = { wrapText: true, vertical: "top" };
    row.getCell("link").font = { color: { argb: "FF1D4ED8" }, underline: true };
  }

  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
  header.alignment = { wrapText: true, vertical: "middle" };
  header.height = 32;
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };

  const buffer = await wb.xlsx.writeBuffer();
  const name = `tickets-${filter}-${today}.xlsx`;
  return new Response(buffer as ArrayBuffer, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    },
  });
}
