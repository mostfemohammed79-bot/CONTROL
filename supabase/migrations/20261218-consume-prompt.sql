-- استهلاك «الطلب المعلّق» بشكل ذرّي: أول رسالة بتاخده، وأي رسالة تانية في نفس
-- اللحظة بترجع false. ده بيمنع رسالتين متزامنتين من تشغيل نداءين للموديل.
create or replace function public.consume_telegram_prompt(p_chat_id bigint)
returns boolean
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_ok boolean;
begin
  update public.telegram_state
     set armed = false,
         updated_at = now()
   where chat_id = p_chat_id
     and armed = true
  returning true into v_ok;

  return coalesce(v_ok, false);
end;
$function$;

revoke all on function public.consume_telegram_prompt(bigint) from public, anon, authenticated;
grant execute on function public.consume_telegram_prompt(bigint) to service_role;
