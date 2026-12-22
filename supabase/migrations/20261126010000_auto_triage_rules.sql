-- Reglas deterministas de triage para tickets importados (sin IA).
-- Se marcan con triage.by = 'regla:*' para distinguirlas de la revisión de Claude.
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
begin
  -- 1) Entregado: el último mensaje humano es nuestro y contiene el envío del código de voucher
  with last_msg as (
    select distinct on (ticket_id) ticket_id, direction, sent_at, text_body
    from public.messages
    where ticket_id is not null and not is_auto
    order by ticket_id, sent_at desc
  )
  update public.tickets t
  set status = 'entregado',
      delivered_at = lm.sent_at,
      needs_attention = false,
      triaged_at = now(),
      triage = jsonb_build_object(
        'state', 'entregado', 'delivered', true, 'delivered_at', lm.sent_at,
        'delivery_evidence', 'Correo nuestro con código de activación del voucher',
        'wait_email_sent', false, 'wait_email_at', null, 'needs_reply', false,
        'reason', 'Regla: último mensaje es el envío del código', 'by', 'regla:codigo')
  from last_msg lm
  where lm.ticket_id = t.id
    and t.imported and t.triaged_at is null
    and lm.direction = 'out'
    and lm.text_body ~* '(envío de código|código para activación|código de activación|c[oó]digo:\s*[A-Z0-9]{8,})';
  get diagnostics n_delivered = row_count;

  -- 2) Publicidad / newsletters: sin respuestas nuestras y con texto de baja de suscripción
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

  -- 3) Solo mensajes automáticos (autorespuestas, rebotes)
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
