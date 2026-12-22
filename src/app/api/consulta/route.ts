import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";
import { db } from "@/lib/supabase/admin";
import { sessionClient } from "@/lib/supabase/server";
import { businessDaysBetween, toBogotaDate, todayBogota } from "@/lib/business-days";

export const runtime = "nodejs";

const ROLES = ["admin", "agent", "consulta"];

/** Email del usuario autenticado por HTTP Basic (email:contraseña de Supabase Auth) o por la sesión de la app. */
async function authenticate(req: NextRequest): Promise<string | null> {
  const header = req.headers.get("authorization") ?? "";
  let email: string | undefined;
  if (header.toLowerCase().startsWith("basic ")) {
    const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 1) return null;
    const client = createClient(env.supabaseUrl(), env.supabaseAnonKey(), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await client.auth.signInWithPassword({
      email: decoded.slice(0, sep).trim().toLowerCase(),
      password: decoded.slice(sep + 1),
    });
    if (error) return null;
    email = data.user?.email?.toLowerCase();
    await client.auth.signOut();
  } else {
    const { data } = await (await sessionClient()).auth.getUser();
    email = data.user?.email?.toLowerCase();
  }
  if (!email) return null;
  const { data: row } = await db().from("allowed_users").select("role").eq("email", email).maybeSingle();
  return row && ROLES.includes(row.role) ? email : null;
}

/**
 * Consulta de estado de solicitudes, SIN contenido de correos.
 * GET /api/consulta?email=cliente@dominio.com   (o ?id=123)
 * Auth: Basic (usuario y contraseña de la app) o sesión iniciada.
 */
export async function GET(req: NextRequest) {
  const user = await authenticate(req);
  if (!user) {
    return NextResponse.json(
      { error: "no autorizado" },
      { status: 401, headers: { "WWW-Authenticate": 'Basic realm="consulta", charset="UTF-8"' } },
    );
  }

  const email = req.nextUrl.searchParams.get("email")?.trim().toLowerCase();
  const id = Number(req.nextUrl.searchParams.get("id"));
  if (!email && !(Number.isInteger(id) && id > 0)) {
    return NextResponse.json({ error: "indique ?email=correo@dominio o ?id=numero" }, { status: 400 });
  }

  let query = db()
    .from("tickets")
    .select("id, requester_email, status, requested_at, delivered_at, last_inbound_at, needs_attention")
    .order("requested_at", { ascending: false })
    .limit(50);
  query = email ? query.eq("requester_email", email) : query.eq("id", id);
  const { data, error } = await query;
  if (error) return NextResponse.json({ error: "error de consulta" }, { status: 500 });

  const today = todayBogota();
  const solicitudes = (data ?? []).map((t) => {
    const entregado = !!t.delivered_at;
    const pendiente = !entregado && t.status !== "cerrado";
    return {
      id: t.id,
      correo: t.requester_email,
      estado: entregado ? "entregado" : t.status === "cerrado" ? "cerrado" : "no_entregado",
      fecha_solicitud: toBogotaDate(new Date(t.requested_at)),
      fecha_entrega: entregado ? toBogotaDate(new Date(t.delivered_at)) : null,
      // Días hábiles desde la solicitud sin que se haya entregado
      dias_habiles_sin_entrega: pendiente ? businessDaysBetween(toBogotaDate(new Date(t.requested_at)), today) : null,
      // Días hábiles desde el último correo del cliente que sigue sin respuesta
      dias_habiles_sin_respuesta:
        pendiente && t.needs_attention && t.last_inbound_at
          ? businessDaysBetween(toBogotaDate(new Date(t.last_inbound_at)), today)
          : null,
    };
  });

  return NextResponse.json(
    { consulta: email ?? id, total: solicitudes.length, solicitudes },
    { headers: { "Cache-Control": "no-store" } },
  );
}
