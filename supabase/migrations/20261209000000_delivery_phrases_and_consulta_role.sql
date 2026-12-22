-- 1) Regla de entrega: además del "envío de código", reconoce las frases con que el equipo
--    confirma entregas hechas por la plataforma del ente certificador (evidencia en captura):
--    "Ya se ha asignado el voucher a tu perfil", "Enviamos evidencia de envío de Voucher",
--    "Envío evidencia de despacho de exámenes", "Sus exámenes acaban de ser enviados…".
--    Si la entrega es posterior al último triage (triage desactualizado), también se actualiza el triage.
-- 2) Rol 'consulta': solo puede usar /api/consulta (estado sin contenido). No es agente.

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
  code_re constant text := '(envío de (link y )?código|código para activación|código de activación|código de acceso|c[oó]digo:\s*[A-Z0-9]{8,}'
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

-- ---------- Rol de solo consulta ----------
alter table public.allowed_users drop constraint if exists allowed_users_role_check;
alter table public.allowed_users add constraint allowed_users_role_check
  check (role in ('admin', 'agent', 'consulta'));

-- 'consulta' NO es agente: no pasa RLS ni ve contenido de correos
create or replace function public.is_agent()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.allowed_users
    where email = lower(coalesce((select auth.jwt() ->> 'email'), ''))
      and role in ('admin', 'agent')
  );
$$;

insert into public.allowed_users (email, name, role)
values ('areaacademica@centicsas.com.co', 'Área Académica (consulta)', 'consulta')
on conflict (email) do update set role = 'consulta';

-- Aplicar la regla ampliada a lo ya importado
select public.auto_triage_rules();
