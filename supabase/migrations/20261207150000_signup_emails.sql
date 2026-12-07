-- Emailuri pentru înscrieri: confirmare automată + campanii promoționale doar la cerere.
-- Implicit totul rulează în modul „dry_run”: nimic nu pleacă spre adrese reale
-- până nu schimbi sv_mail_config.mode în 'live'.

create extension if not exists pg_net;

-- 1. Coloane noi pe sv_signups ------------------------------------------------
alter table public.sv_signups
  add column if not exists unsub_token uuid not null default gen_random_uuid(),
  add column if not exists unsubscribed_at timestamptz,
  add column if not exists confirmation_sent_at timestamptz;
create unique index if not exists sv_signups_unsub_token_key on public.sv_signups (unsub_token);

-- Site-ul are voie să scrie DOAR câmpurile formularului (nu poate seta token, dezabonare etc.).
revoke insert, select, update, delete on public.sv_signups from anon, authenticated;
grant insert (name, email, city, device, consent) on public.sv_signups to anon, authenticated;

-- 2. Configurare (un singur rând) ----------------------------------------------
create table if not exists public.sv_mail_config (
  id          int primary key default 1 check (id = 1),
  mode        text not null default 'dry_run' check (mode in ('dry_run', 'live')),
  from_name   text not null default 'Spitalul Virtual',
  reply_to    text,
  -- în modul live se trimit confirmări doar înscrierilor făcute după momentul ăsta
  live_since  timestamptz,
  site_url    text not null default 'https://stancupatrick1.github.io/spitalul-virtual'
);
insert into public.sv_mail_config (id) values (1) on conflict do nothing;

-- 3. Campanii promoționale (create doar la cererea lui Patrick) ----------------
create table if not exists public.sv_campaigns (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  subject     text not null,
  body_text   text not null,
  body_html   text,
  -- draft → test (un singur email către test_to) → approved (toți abonații) → done
  status      text not null default 'draft' check (status in ('draft', 'test', 'approved', 'done')),
  test_to     text,
  approved_at timestamptz
);

-- 4. Jurnalul tuturor emailurilor ----------------------------------------------
create table if not exists public.sv_email_log (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  finished_at timestamptz,
  signup_id   bigint references public.sv_signups (id) on delete cascade,
  campaign_id bigint references public.sv_campaigns (id) on delete cascade,
  kind        text not null check (kind in ('confirmation', 'promo', 'promo_test')),
  to_email    text not null,
  mode        text not null check (mode in ('dry_run', 'live')),
  status      text not null default 'pending' check (status in ('pending', 'dry_run', 'sent', 'error')),
  subject     text,
  body_text   text,
  error       text
);
-- niciodată două emailuri reale de același fel către aceeași persoană
create unique index if not exists sv_email_log_once
  on public.sv_email_log (coalesce(signup_id, 0), kind, coalesce(campaign_id, 0))
  where status in ('pending', 'sent');

alter table public.sv_mail_config enable row level security;
alter table public.sv_campaigns   enable row level security;
alter table public.sv_email_log   enable row level security;
revoke all on public.sv_mail_config, public.sv_campaigns, public.sv_email_log from anon, authenticated;

-- 5. Ia din coadă emailurile de trimis (folosit doar de Edge Function) ---------
create or replace function public.sv_claim_emails(p_limit int default 20)
returns table (log_id bigint, kind text, mode text, to_email text, name text, device text,
               unsub_token uuid, campaign_id bigint)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  cfg public.sv_mail_config;
  n int;
begin
  select * into cfg from public.sv_mail_config where id = 1;

  -- a) confirmări pentru înscrieri noi
  return query
  with cand as (
    select s.id, s.email, s.name, s.device, s.unsub_token
    from public.sv_signups s
    where s.confirmation_sent_at is null
      and s.unsubscribed_at is null
      and (cfg.mode = 'dry_run' or (cfg.live_since is not null and s.created_at >= cfg.live_since))
      and not exists (select 1 from public.sv_email_log l
                      where l.signup_id = s.id and l.kind = 'confirmation'
                        and (l.status in ('pending', 'sent') or (cfg.mode = 'dry_run' and l.status = 'dry_run')))
      and (select count(*) from public.sv_email_log l
           where l.signup_id = s.id and l.kind = 'confirmation' and l.status = 'error') < 3
    order by s.id
    limit p_limit
    for update of s skip locked
  ), ins as (
    insert into public.sv_email_log (signup_id, kind, to_email, mode)
    select c.id, 'confirmation', c.email, cfg.mode from cand c
    on conflict do nothing
    returning id, signup_id
  )
  select ins.id, 'confirmation'::text, cfg.mode, c.email, c.name, c.device, c.unsub_token, null::bigint
  from ins join cand c on c.id = ins.signup_id;

  get diagnostics n = row_count;
  if n >= p_limit then return; end if;

  -- b) email de test pentru o campanie (doar către test_to)
  return query
  with cand as (
    select c.id, c.test_to from public.sv_campaigns c
    where c.status = 'test' and c.test_to is not null
      and not exists (select 1 from public.sv_email_log l
                      where l.campaign_id = c.id and l.kind = 'promo_test'
                        and (l.status in ('pending', 'sent') or (cfg.mode = 'dry_run' and l.status = 'dry_run')))
    order by c.id limit 1
  ), ins as (
    insert into public.sv_email_log (campaign_id, kind, to_email, mode)
    select c.id, 'promo_test', c.test_to, cfg.mode from cand c
    on conflict do nothing
    returning id, campaign_id
  )
  select ins.id, 'promo_test'::text, cfg.mode, c.test_to, null::text, null::text, null::uuid, c.id
  from ins join cand c on c.id = ins.campaign_id;

  -- c) campanie aprobată: toți cei care nu s-au dezabonat
  return query
  with camp as (
    select c.id from public.sv_campaigns c where c.status = 'approved' order by c.id limit 1
  ), cand as (
    select s.id, s.email, s.name, s.device, s.unsub_token, camp.id as cid
    from public.sv_signups s cross join camp
    where s.unsubscribed_at is null
      and not exists (select 1 from public.sv_email_log l
                      where l.signup_id = s.id and l.campaign_id = camp.id and l.kind = 'promo'
                        and (l.status in ('pending', 'sent') or (cfg.mode = 'dry_run' and l.status = 'dry_run')))
    order by s.id
    limit greatest(p_limit - n, 0)
    for update of s skip locked
  ), ins as (
    insert into public.sv_email_log (signup_id, campaign_id, kind, to_email, mode)
    select c.id, c.cid, 'promo', c.email, cfg.mode from cand c
    on conflict do nothing
    returning id, signup_id
  )
  select ins.id, 'promo'::text, cfg.mode, c.email, c.name, c.device, c.unsub_token, c.cid
  from ins join cand c on c.id = ins.signup_id;
end $$;
revoke all on function public.sv_claim_emails(int) from public, anon, authenticated;
grant execute on function public.sv_claim_emails(int) to service_role;

-- 6. Dezabonare (pagina dezabonare.html de pe site o apelează cu cheia publică) --
create or replace function public.sv_unsubscribe(p_token uuid)
returns boolean
language sql security definer set search_path = '' as $$
  with u as (
    update public.sv_signups set unsubscribed_at = coalesce(unsubscribed_at, now())
    where unsub_token = p_token returning 1
  ) select exists (select 1 from u);
$$;
revoke all on function public.sv_unsubscribe(uuid) from public;
grant execute on function public.sv_unsubscribe(uuid) to anon, authenticated, service_role;

-- 7. La fiecare înscriere nouă, trezește Edge Function-ul -----------------------
-- Funcția nu primește date din corpul cererii: ea citește singură coada din baza de date,
-- deci un apel din afară nu poate trimite emailuri către adrese alese de altcineva.
create or replace function public.sv_signups_notify()
returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    perform net.http_post(
      url := 'https://ffpofvvhambdyquoqvuh.supabase.co/functions/v1/sv-mailer',
      body := '{"reason":"signup"}'::jsonb,
      headers := '{"Content-Type":"application/json"}'::jsonb,
      timeout_milliseconds := 10000
    );
  exception when others then
    raise warning 'sv_signups_notify: %', sqlerrm;  -- înscrierea nu trebuie să pice din cauza emailului
  end;
  return null;
end $$;
revoke all on function public.sv_signups_notify() from public, anon, authenticated;

drop trigger if exists sv_signups_send_confirmation on public.sv_signups;
create trigger sv_signups_send_confirmation
  after insert on public.sv_signups
  for each statement execute function public.sv_signups_notify();
