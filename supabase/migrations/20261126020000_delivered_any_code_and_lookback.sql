-- 1) Entregado = se envió el código del voucher en cualquier momento del hilo (no solo como último mensaje).
--    Si el cliente escribió después, el ticket sigue Entregado pero con needs_attention = true.
-- 2) La cola del correo de espera usa una ventana de actividad (sla_lookback_days) en vez de sla_start_date.

insert into public.settings (key, value) values ('sla_lookback_days', '60')
on conflict (key) do nothing;
delete from public.settings where key = 'sla_start_date';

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
  code_re constant text := '(envío de (link y )?código|código para activación|código de activación|código de acceso|c[oó]digo:\s*[A-Z0-9]{8,})';
begin
  -- 1) Entregado: algún mensaje nuestro (no automático) con el envío del código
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
      -- Importado sin revisar y sin mensajes posteriores del cliente: queda revisado por la regla
      triaged_at = case when t.imported and t.triaged_at is null and lm.direction = 'out' then now() else t.triaged_at end,
      triage = case when t.imported and t.triaged_at is null and lm.direction = 'out' then jsonb_build_object(
        'state', 'entregado', 'delivered', true, 'delivered_at', fc.sent_at,
        'delivery_evidence', 'Correo nuestro con código de activación del voucher',
        'wait_email_sent', false, 'wait_email_at', null, 'needs_reply', false,
        'reason', 'Regla: se envió el código', 'by', 'regla:codigo') else t.triage end
  from first_code fc
  join last_msg lm on lm.ticket_id = fc.ticket_id
  where fc.ticket_id = t.id
    and t.status <> 'cerrado'
    and (t.delivered_at is null or t.status <> 'entregado');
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

-- Tickets que el triage marcó con entrega pero quedaron abiertos por tener respuesta pendiente
update public.tickets
set status = 'entregado'
where delivered_at is not null and status in ('abierto', 'en_proceso');
