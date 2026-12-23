-- Falso positivo de entrega: la plantilla de espera ("En cuanto tengamos el código de activación
-- se lo enviaremos…") cumplía la regla de entrega. Se quitan las frases ambiguas, se reconocen
-- "corrección/cambio de código" y "Código de acceso: XXXX", y la regla ya no pisa un cambio
-- de estado manual posterior. Se revierten los tickets marcados solo por la plantilla de espera.

create or replace function public.auto_triage_rules()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  n_delivered int;
  n_bulk int;
  n_auto int;
  -- Sin frases sueltas como "código de activación": la plantilla de espera dice
  -- "En cuanto tengamos el código de activación se lo enviaremos" y no es entrega.
  code_re constant text := '((env[ií]o|correcci[oó]n|cambio) de (link y )?c[oó]digo|c[oó]digo( de acceso)?:\s*[A-Z0-9]{6,}'
    || '|asignado (el |los |tu |su )?vouchers?'
    || '|evidencia de (env[ií]o|despacho)'
    || '|(ex[aá]men(es)?|vouchers?|c[oó]digos?( de ex[aá]men)?) (acaban? de ser|fue(ron)?|han? sido) (enviado|asignado|despachado)s?)';
begin
  -- 1) Entregado: algún mensaje nuestro (no automático) con el envío del código / evidencia de entrega
  with first_code as (
    select distinct on (ticket_id) ticket_id, sent_at
    from public.messages
    where ticket_id is not null and direction = 'out' and not is_auto and text_body ~* code_re
    order by ticket_id, sent_at asc
  ),
  last_msg as (
    select distinct on (ticket_id) ticket_id, direction
    from public.messages
    where ticket_id is not null and not is_auto
    order by ticket_id, sent_at desc
  )
  update public.tickets t
  set status = 'entregado',
      delivered_at = fc.sent_at,
      needs_attention = (lm.direction = 'in'),
      triaged_at = case
        when (t.imported and t.triaged_at is null and lm.direction = 'out') or t.triaged_at < fc.sent_at then now()
        else t.triaged_at end,
      triage = case
        when (t.imported and t.triaged_at is null and lm.direction = 'out') or t.triaged_at < fc.sent_at then jsonb_build_object(
          'state', 'entregado', 'delivered', true, 'delivered_at', fc.sent_at,
          'delivery_evidence', 'Correo nuestro con código o evidencia de envío del voucher/examen',
          'wait_email_sent', t.wait_sent_at is not null, 'wait_email_at', t.wait_sent_at,
          'needs_reply', (lm.direction = 'in'),
          'reason', 'Regla: se envió el código / evidencia de entrega', 'by', 'regla:codigo')
        else t.triage end
  from first_code fc
  join last_msg lm on lm.ticket_id = fc.ticket_id
  where fc.ticket_id = t.id
    and t.status <> 'cerrado'
    and (t.delivered_at is null or t.status <> 'entregado')
    -- Respeta un cambio de estado manual hecho después de ese correo
    and not exists (
      select 1 from public.audit_log a
      where a.ticket_id = t.id and a.action like 'status:%' and a.created_at > fc.sent_at
    );
  get diagnostics n_delivered = row_count;

  -- 2) Publicidad / newsletters
  update public.tickets t
  set status = 'cerrado', closed_at = t.last_message_at, needs_attention = false, triaged_at = now(),
      triage = jsonb_build_object('state', 'sin_accion', 'delivered', false, 'needs_reply', false,
        'wait_email_sent', false, 'reason', 'Regla: newsletter/publicidad', 'by', 'regla:newsletter')
  where t.imported and t.triaged_at is null
    and not exists (select 1 from public.messages m where m.ticket_id = t.id and m.direction = 'out' and not m.is_auto)
    and exists (
      select 1 from public.messages m
      where m.ticket_id = t.id and m.direction = 'in'
        and m.text_body ~* '(cancelar (la )?suscripci|darme de baja|darse de baja|unsubscribe|dejar de recibir (estos|este tipo de) correos|ver en el navegador|view in browser)'
    );
  get diagnostics n_bulk = row_count;

  -- 3) Solo mensajes automáticos
  update public.tickets t
  set status = 'cerrado', closed_at = t.last_message_at, needs_attention = false, triaged_at = now(),
      triage = jsonb_build_object('state', 'sin_accion', 'delivered', false, 'needs_reply', false,
        'wait_email_sent', false, 'reason', 'Regla: solo mensajes automáticos', 'by', 'regla:automaticos')
  where t.imported and t.triaged_at is null
    and not exists (select 1 from public.messages m where m.ticket_id = t.id and not m.is_auto);
  get diagnostics n_auto = row_count;

  return jsonb_build_object('entregados', n_delivered, 'newsletters', n_bulk, 'solo_automaticos', n_auto);
end;
$$;

revoke execute on function public.auto_triage_rules() from public, anon, authenticated;

-- Revertir: entregados cuyo único "código" fue la plantilla de espera
with wrong as (
  select t.id
  from public.tickets t
  where t.status = 'entregado'
    and exists (
      select 1 from public.messages m
      where m.ticket_id = t.id and m.direction = 'out' and not m.is_auto
        and m.text_body ~* 'en cuanto tengamos el c[oó]digo de activaci[oó]n'
    )
    and not exists (
      select 1 from public.messages m
      where m.ticket_id = t.id and m.direction = 'out' and not m.is_auto
        and m.text_body ~* '((env[ií]o|correcci[oó]n|cambio) de (link y )?c[oó]digo|c[oó]digo( de acceso)?:\s*[A-Z0-9]{6,}|asignado (el |los |tu |su )?vouchers?|evidencia de (env[ií]o|despacho)|(ex[aá]men(es)?|vouchers?|c[oó]digos?( de ex[aá]men)?) (acaban? de ser|fue(ron)?|han? sido) (enviado|asignado|despachado)s?)'
    )
    and coalesce(t.triage ->> 'by', '') in ('', 'regla:codigo')
),
last_msg as (
  select distinct on (ticket_id) ticket_id, direction
  from public.messages
  where ticket_id in (select id from wrong) and not is_auto
  order by ticket_id, sent_at desc
),
upd as (
  update public.tickets t
  set status = (case when lm.direction = 'in' then 'abierto' else 'en_proceso' end)::public.ticket_status,
      delivered_at = null,
      needs_attention = (lm.direction = 'in'),
      triage = case when t.triage ->> 'by' = 'regla:codigo' then null else t.triage end,
      triaged_at = case when t.triage ->> 'by' = 'regla:codigo' then null else t.triaged_at end
  from last_msg lm
  where lm.ticket_id = t.id
  returning t.id, t.status
)
insert into public.audit_log (ticket_id, actor, action, details)
select id, 'sistema', 'revert_entregado', jsonb_build_object('motivo', 'Falso positivo: plantilla de espera', 'status', status)
from upd;

select public.auto_triage_rules();
