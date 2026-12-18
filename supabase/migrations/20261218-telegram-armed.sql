-- «مسلّح»: مفيش معالجة لأي رسالة محتوى إلا بعد ما المستخدم يختار زرار
-- والبوت يطلب منه يبعت. بعد تنفيذ الطلب بيتقفل تاني.
alter table public.telegram_state add column if not exists armed boolean not null default false;
