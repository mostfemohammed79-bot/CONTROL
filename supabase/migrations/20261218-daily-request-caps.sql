-- ---------------------------------------------------------------------------
-- حدود الطلبات اليومية (١٨ ديسمبر ٢٠٢٦): BASIC 10 / PRO 20 / MAX 30
--
-- «طلب» = نداء واحد للموديل: رد على تعليق، سكريبت فيديو، صورة، أو رسالة صوتية.
-- المسارات المحلية (التحية، المنيو، الرصيد، التوجيه) مش بتتحسب.
--
-- العمود اللي كان اسمه daily_replies بيتحوّل لـ daily_requests لأنه بقى بيعد
-- كل الطلبات مش الردود بس.
-- ---------------------------------------------------------------------------

alter table public.plans rename column daily_replies to daily_requests;

update public.plans set daily_requests = 10 where id = 'basic';
update public.plans set daily_requests = 20 where id = 'pro';
update public.plans set daily_requests = 30 where id = 'max';

update public.plans
   set features = to_jsonb(array['10 طلبات يومياً (رد، سكريبت، صورة، صوت)', 'حتى 10 منشورات مجدولة', 'حتى 20 محادثة محفوظة', 'أفكار وسكريبتات وعناوين وهاشتاجات'])
 where id = 'basic';

update public.plans
   set features = to_jsonb(array['20 طلب يومياً (رد، سكريبت، صورة، صوت)', 'منشورات مجدولة بلا حد', 'محادثات محفوظة بلا حد', 'خطة محتوى أسبوعية'])
 where id = 'pro';

update public.plans
   set features = to_jsonb(array['30 طلب يومياً (رد، سكريبت، صورة، صوت)', 'كل مزايا PRO', 'خطة محتوى أسبوعية', 'أولوية في الدعم'])
 where id = 'max';

-- كل طلب = نداء واحد: مفيش «٥ ردود في طلب واحد» بعد كده.
create or replace function public.reply_plan_limits(p_plan text)
returns table(per_request integer, max_per_request integer, daily_ceiling integer)
language sql
stable
as $function$
  select 1, 1,
    coalesce(
      (select p.daily_requests from public.plans p where p.id = coalesce(p_plan, 'basic')),
      10
    );
$function$;

grant execute on function public.reply_plan_limits(text) to authenticated, service_role;
