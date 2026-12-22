import "server-only";
import { db } from "@/lib/supabase/admin";
import { DEFAULT_BLOCKED_SENDERS } from "@/lib/mail/filters";

export type Settings = {
  sla_business_days: number;
  sla_skip_angry: boolean;
  /** Solo entran a la cola de espera / vencidos los tickets con actividad del cliente en estos días. */
  sla_lookback_days: number;
  signature: string;
  response_guidelines: string;
  /** Remitentes que nunca crean ticket: dominios o direcciones, uno por línea (# = comentario). */
  blocked_senders: string;
};

const DEFAULTS: Settings = {
  sla_business_days: 10,
  sla_skip_angry: true,
  sla_lookback_days: 60,
  signature: "Cordialmente,\nÁrea de Exámenes",
  response_guidelines: "",
  blocked_senders: DEFAULT_BLOCKED_SENDERS,
};

export async function getSettings(): Promise<Settings> {
  const { data, error } = await db().from("settings").select("key, value");
  if (error) throw error;
  const out = { ...DEFAULTS } as Record<string, unknown>;
  for (const row of data ?? []) out[row.key] = row.value;
  return out as Settings;
}

export async function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
  const { error } = await db().from("settings").upsert({ key, value });
  if (error) throw error;
}

/** ISO de hace N días (ventana de actividad del SLA). */
export function lookbackSince(days: number): string {
  return new Date(Date.now() - days * 86400000).toISOString();
}
