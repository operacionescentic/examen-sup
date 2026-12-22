/**
 * Filtros de spam / publicidad: lo que no debe convertirse en ticket.
 *
 * 1) Lista de bloqueo (Ajustes → "Remitentes bloqueados"): una entrada por línea.
 *    - "dominio.com"         → bloquea dominio.com y cualquier subdominio (online.dominio.com)
 *    - "usuario@dominio.com" → bloquea solo esa dirección
 * 2) Publicidad por contenido: el correo trae texto de baja de suscripción y no parece una solicitud.
 *    Solo se aplica a correos que abrirían un ticket NUEVO (nunca a respuestas de hilos existentes).
 */

export const DEFAULT_BLOCKED_SENDERS = [
  "# Publicidad de Certiprof (los correos operativos de otras direcciones @certiprof.com sí entran)",
  "getcertiprof.com",
  "mail-certiprof.com",
  "certiprofteam.com",
  "marketing@certiprof.com",
  "jcooper@certiprof.com",
  "iramirez@certiprof.com",
  "csanchez@certiprof.com",
  "dmercedes@certiprof.com",
  "latehortua@certiprof.com",
  "# Notificaciones de servicios",
  "pinterest.com",
  "credly.com",
  "read.ai",
].join("\n");

export function parseBlockList(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map((l) => l.replace(/#.*/, "").trim().toLowerCase())
    .filter(Boolean);
}

export function isBlockedSender(email: string, list: string[]): boolean {
  const e = email.toLowerCase();
  const domain = e.split("@")[1] ?? "";
  return list.some((entry) =>
    entry.includes("@") ? e === entry : domain === entry || domain.endsWith(`.${entry}`),
  );
}

const UNSUBSCRIBE_RE =
  /(cancelar (la |tu |su )?suscripci|anular (la )?suscripci|darme de baja|darse de baja|date de baja|unsubscribe|dejar de recibir (estos|este tipo de|nuestros) correos|no (deseas|desea|quieres) recibir (más )?(estos )?correos|ver en (el )?navegador|view in (your )?browser|manage (your )?(email )?preferences|preferencias de (correo|suscripci))/i;

// Frases propias de una solicitud real: si aparecen, no se descarta aunque la firma traiga texto de baja
const REQUEST_RE =
  /(solicit[oa] |solicitud|requiero|necesito|quedo (muy )?atent|agradezco|agradecer[ií]a|mi (examen|voucher|c[oó]digo)|mis datos|c[eé]dula|c\.c\.? ?\d)/i;

/** Texto escrito en este correo (sin la parte citada de correos anteriores). */
function ownText(text: string): string {
  return text.split(/\n(El .{5,160} escribió:|On .{5,160} wrote:|De: |From: )/)[0];
}

export function looksLikeBulkMail(text: string): boolean {
  const own = ownText(text);
  return UNSUBSCRIBE_RE.test(own) && !REQUEST_RE.test(own);
}
