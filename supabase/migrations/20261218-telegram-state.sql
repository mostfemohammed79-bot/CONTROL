-- وضع البوت لكل شات: الوضع اللي اختاره المستخدم من أزرار الإنلاين.
create table if not exists public.telegram_state (
  chat_id bigint primary key,
  mode text not null default 'reply',
  updated_at timestamptz not null default now()
);

alter table public.telegram_state enable row level security;

-- مفيش وصول من المتصفح: الدالة بتستخدم service_role بس.
revoke all on public.telegram_state from anon, authenticated;
grant all on public.telegram_state to service_role;
