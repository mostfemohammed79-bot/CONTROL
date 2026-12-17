-- مراجعة طلبات الدفع من خارج التطبيق (وكيل مراجعة) عبر دالة Edge بمفتاح الخدمة.
-- المنطق كله هنا في الداتابيز عشان يفضل مصدر واحد للحقيقة:
--   * الطلب لازم يكون pending حقيقي.
--   * المبلغ لازم يطابق plan_price_egp(الخطة، تاريخ إنشاء الطلب).
--   * الإيصال لازم يكون موجود وحكمه 'clear' للموافقة.
--   * بيتسجل مين راجع وامتى (decided_by / decided_at).

create or replace function public.service_review_payment(
  p_request_id uuid,
  p_approve boolean,
  p_amount_received integer default null,
  p_receipt_verdict text default null,
  p_reviewer text default 'reviewer-agent'
)
returns public.payment_requests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role     text := coalesce(current_setting('request.jwt.claims', true)::jsonb ->> 'role', '');
  v_req      public.payment_requests;
  v_expected integer;
begin
  if v_role <> 'service_role' then
    raise exception 'not_allowed' using errcode = '42501';
  end if;

  select * into v_req from public.payment_requests as r where r.id = p_request_id for update;
  if not found then
    raise exception 'request_not_found' using errcode = 'P0002';
  end if;
  if v_req.status <> 'pending' then
    raise exception 'request_already_decided' using errcode = '23505';
  end if;

  if p_approve then
    if v_req.receipt_path is null then
      raise exception 'receipt_missing' using errcode = '22023';
    end if;
    if p_receipt_verdict is null or p_receipt_verdict not in ('clear', 'unreadable') then
      raise exception 'receipt_verdict_required' using errcode = '22023';
    end if;
    if p_receipt_verdict = 'unreadable' then
      raise exception 'receipt_unreadable' using errcode = '22023';
    end if;
    if p_amount_received is null then
      raise exception 'amount_required' using errcode = '22023';
    end if;

    v_expected := public.plan_price_egp(v_req.plan, v_req.created_at);
    if p_amount_received <> v_expected then
      raise exception 'amount_mismatch' using errcode = '22023',
        hint = 'المبلغ لازم يطابق سعر الخطة وقت الطلب.';
    end if;
  end if;

  update public.payment_requests as r
     set status              = case when p_approve then 'approved' else 'rejected' end,
         decided_at          = now(),
         decided_by          = coalesce(nullif(trim(p_reviewer), ''), 'reviewer-agent'),
         amount_received_egp = p_amount_received
   where r.id = p_request_id
  returning * into v_req;

  if p_approve then
    update public.profiles as p
       set plan            = v_req.plan,
           plan_expires_at = now() + interval '1 month',
           updated_at      = now()
     where p.id = v_req.user_id;
  end if;

  return v_req;
end;
$$;

revoke all on function public.service_review_payment(uuid, boolean, integer, text, text) from public;
grant execute on function public.service_review_payment(uuid, boolean, integer, text, text) to service_role;
