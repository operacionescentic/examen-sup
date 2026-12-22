-- Nada se envía sin aprobación humana: se elimina el envío automático del correo de espera.
delete from public.settings where key = 'sla_auto_send';
