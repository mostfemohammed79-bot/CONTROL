-- أول ضغطة على زرار في الجلسة بتشرح إيه اللي تبعته، وبعدها الوضع بيتفعّل على طول.
alter table public.telegram_state add column if not exists explained_modes text[] not null default '{}';
