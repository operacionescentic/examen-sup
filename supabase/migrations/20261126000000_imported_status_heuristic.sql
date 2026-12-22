-- Tickets importados sin triage: estado provisional según el último mensaje humano.
-- Último mensaje nuestro → en_proceso (respondido). Último del cliente → abierto (sin responder).
with last_msg as (
  select distinct on (ticket_id) ticket_id, direction
  from public.messages
  where ticket_id is not null and not is_auto
  order by ticket_id, sent_at desc
)
update public.tickets t
set status = case when lm.direction = 'out' then 'en_proceso'::public.ticket_status else 'abierto'::public.ticket_status end,
    needs_attention = (lm.direction = 'in')
from last_msg lm
where lm.ticket_id = t.id
  and t.imported
  and t.triaged_at is null
  and t.status in ('abierto', 'en_proceso');
