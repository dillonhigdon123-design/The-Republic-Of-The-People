-- The Republic of the People - reviewed Supabase schema
-- Safe for a new project. Do not run against a database containing app data without a migration review.
create extension if not exists pgcrypto;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (char_length(username) between 3 and 24),
  role text not null default 'member' check (role in ('member','leader','admin')),
  created_at timestamptz not null default now()
);

create table public.rooms (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]{2,32}$'),
  name text not null check (char_length(name) between 1 and 50),
  created_at timestamptz not null default now()
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  room_slug text not null references public.rooms(slug) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 1500),
  created_at timestamptz not null default now()
);
create index messages_room_created_idx on public.messages(room_slug, created_at desc);

create table public.reports (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.messages(id) on delete cascade,
  reporter_id uuid not null references public.profiles(id) on delete cascade,
  reason text not null check (char_length(btrim(reason)) between 3 and 500),
  status text not null default 'open' check (status in ('open','reviewed','dismissed')),
  created_at timestamptz not null default now(),
  unique(message_id, reporter_id)
);

create table public.government_decisions (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 3 and 120),
  details text not null check (char_length(btrim(details)) between 3 and 2000),
  decision_type text not null check (decision_type in ('law','admin_change','member_ban','other')),
  target_user_id uuid references public.profiles(id) on delete set null,
  ban_reason text,
  proposed_by uuid not null references public.profiles(id),
  leader_approvals uuid[] not null default '{}',
  vetoed boolean not null default false,
  veto_reason text,
  status text not null default 'pending' check (status in ('pending','approved','vetoed','overridden','rejected')),
  created_at timestamptz not null default now(),
  check (decision_type <> 'member_ban' or (target_user_id is not null and ban_reason is not null and char_length(btrim(ban_reason)) between 3 and 500))
);

create table public.bans (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  decision_id uuid not null unique references public.government_decisions(id),
  reason text not null,
  banned_at timestamptz not null default now()
);

insert into public.rooms(slug,name) values
 ('general','General'), ('announcements','Announcements'), ('ideas','Ideas');

-- Keep the constitutional role counts bounded. Role assignment is performed by the project owner.
create or replace function public.enforce_role_limits()
returns trigger language plpgsql security definer set search_path = '' as $$
declare role_count integer;
begin
  if tg_op = 'UPDATE' and new.role = old.role then return new; end if;
  perform pg_catalog.pg_advisory_xact_lock(741902);
  if new.role = 'leader' then
    select count(*) into role_count from public.profiles where role = 'leader' and id <> new.id;
    if role_count >= 3 then raise exception 'The Republic can have exactly three Leaders.'; end if;
  elsif new.role = 'admin' then
    select count(*) into role_count from public.profiles where role = 'admin' and id <> new.id;
    if role_count >= 1 then raise exception 'The Republic can have only one Administrator.'; end if;
  end if;
  return new;
end; $$;
create trigger enforce_profile_role_limits before insert or update of role on public.profiles
for each row execute function public.enforce_role_limits();

-- Create a member profile automatically. Duplicate requested usernames get a deterministic fallback.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare requested_name text; fallback_name text;
begin
  requested_name := left(btrim(coalesce(new.raw_user_meta_data->>'username','')),24);
  if char_length(requested_name) < 3 then
    requested_name := 'citizen_' || left(replace(new.id::text,'-',''),12);
  end if;
  fallback_name := 'citizen_' || left(replace(new.id::text,'-',''),12);
  insert into public.profiles(id, username)
  values(new.id, requested_name)
  on conflict (username) do nothing;
  if not exists(select 1 from public.profiles where id = new.id) then
    insert into public.profiles(id, username) values(new.id, fallback_name);
  end if;
  return new;
end; $$;
create trigger on_auth_user_created after insert on auth.users
for each row execute function public.handle_new_user();

create or replace function public.is_leader()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.profiles where id = (select auth.uid()) and role = 'leader');
$$;
create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.profiles where id = (select auth.uid()) and role = 'admin');
$$;

-- Every distinct Leader must vote. After an Administrator veto, all three must vote again to override.
create or replace function public.leader_vote(p_decision uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare d public.government_decisions; approval_count integer;
begin
  if (select auth.uid()) is null or not public.is_leader() then raise exception 'Only signed-in Leaders may vote.'; end if;
  select * into d from public.government_decisions where id = p_decision for update;
  if not found or d.status not in ('pending','vetoed') then raise exception 'This decision is not open for voting.'; end if;
  if (select auth.uid()) = any(d.leader_approvals) then raise exception 'You have already voted in this round.'; end if;
  update public.government_decisions
    set leader_approvals = array_append(leader_approvals, (select auth.uid()))
    where id = p_decision returning * into d;
  select count(*) into approval_count
    from unnest(d.leader_approvals) as approved_user(user_id)
    join public.profiles p on p.id = approved_user.user_id
    where p.role = 'leader';
  if approval_count = 3 then
    update public.government_decisions
      set status = case when d.vetoed then 'overridden' else 'approved' end
      where id = p_decision;
    if d.decision_type = 'member_ban' then
      insert into public.bans(user_id, decision_id, reason)
      values(d.target_user_id, d.id, d.ban_reason)
      on conflict(user_id) do update set decision_id = excluded.decision_id, reason = excluded.reason, banned_at = now();
    end if;
  end if;
end; $$;

create or replace function public.admin_veto(p_decision uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare d public.government_decisions;
begin
  if (select auth.uid()) is null or not public.is_admin() then raise exception 'Only the Administrator may veto.'; end if;
  if char_length(btrim(coalesce(p_reason,''))) < 3 then raise exception 'Please provide a reason of at least 3 characters.'; end if;
  select * into d from public.government_decisions where id = p_decision for update;
  if not found or d.status <> 'approved' then raise exception 'Only an approved decision can be vetoed.'; end if;
  update public.government_decisions
    set status = 'vetoed', vetoed = true, veto_reason = btrim(p_reason), leader_approvals = '{}'
    where id = p_decision;
  delete from public.bans where decision_id = p_decision;
end; $$;

alter table public.profiles enable row level security;
alter table public.rooms enable row level security;
alter table public.messages enable row level security;
alter table public.reports enable row level security;
alter table public.government_decisions enable row level security;
alter table public.bans enable row level security;

create policy profiles_read_authenticated on public.profiles for select to authenticated using (true);
create policy rooms_read_authenticated on public.rooms for select to authenticated using (true);
create policy messages_read_authenticated on public.messages for select to authenticated using (true);
create policy messages_insert_not_banned on public.messages for insert to authenticated
  with check (user_id = (select auth.uid()) and not exists(select 1 from public.bans where user_id = (select auth.uid())));
create policy reports_insert_own on public.reports for insert to authenticated
  with check (reporter_id = (select auth.uid()) and exists(select 1 from public.messages m where m.id = message_id));
create policy reports_read_leaders on public.reports for select to authenticated using (public.is_leader());
create policy reports_update_leaders on public.reports for update to authenticated
  using (public.is_leader()) with check (public.is_leader());
create policy decisions_read_government on public.government_decisions for select to authenticated
  using (public.is_leader() or public.is_admin());
create policy decisions_insert_leader on public.government_decisions for insert to authenticated
  with check (public.is_leader() and proposed_by = (select auth.uid()));
create policy bans_read_government_or_self on public.bans for select to authenticated
  using (user_id = (select auth.uid()) or public.is_leader() or public.is_admin());

-- Browser clients get only the permissions needed by the UI; role changes are never client-writable.
grant usage on schema public to authenticated;
grant select on public.profiles, public.rooms, public.messages to authenticated;
grant insert on public.messages, public.reports to authenticated;
grant select, update on public.reports to authenticated;
grant select, insert on public.government_decisions to authenticated;
grant select on public.bans to authenticated;
revoke all on function public.is_leader() from public, anon;
revoke all on function public.is_admin() from public, anon;
revoke all on function public.leader_vote(uuid) from public, anon;
revoke all on function public.admin_veto(uuid,text) from public, anon;
grant execute on function public.is_leader() to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.leader_vote(uuid) to authenticated;
grant execute on function public.admin_veto(uuid,text) to authenticated;

-- Enable live message inserts without resetting the existing publication.
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages'
  ) then
    alter publication supabase_realtime add table public.messages;
  end if;
end $$;

-- Additional hardening applied after the initial schema review.
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;
create or replace function private.is_leader()
returns boolean language sql stable security definer set search_path = '' as $$
 select exists(select 1 from public.profiles where id = (select auth.uid()) and role = 'leader');
$$;
create or replace function private.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
 select exists(select 1 from public.profiles where id = (select auth.uid()) and role = 'admin');
$$;
revoke all on function private.is_leader() from public, anon;
revoke all on function private.is_admin() from public, anon;
grant execute on function private.is_leader() to authenticated;
grant execute on function private.is_admin() to authenticated;
create or replace function public.is_leader()
returns boolean language sql stable security invoker set search_path = '' as $$ select private.is_leader(); $$;
create or replace function public.is_admin()
returns boolean language sql stable security invoker set search_path = '' as $$ select private.is_admin(); $$;
revoke all on function public.is_leader() from public, anon;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_leader() to authenticated;
grant execute on function public.is_admin() to authenticated;
revoke all on function public.enforce_role_limits() from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke insert on public.government_decisions from authenticated;
grant insert(title, details, decision_type, target_user_id, ban_reason, proposed_by) on public.government_decisions to authenticated;
revoke update on public.reports from authenticated;
grant update(status) on public.reports to authenticated;
create index if not exists messages_user_id_idx on public.messages(user_id);
create index if not exists reports_reporter_id_idx on public.reports(reporter_id);
create index if not exists government_decisions_proposed_by_idx on public.government_decisions(proposed_by);
create index if not exists government_decisions_target_user_id_idx on public.government_decisions(target_user_id);
create or replace function public.leader_vote(p_decision uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare d public.government_decisions; approval_count integer;
begin
 if (select auth.uid()) is null or not private.is_leader() then raise exception 'Only signed-in Leaders may vote.'; end if;
 select * into d from public.government_decisions where id = p_decision for update;
 if not found or d.status not in ('pending','vetoed') then raise exception 'This decision is not open for voting.'; end if;
 if (select auth.uid()) = any(d.leader_approvals) then raise exception 'You have already voted in this round.'; end if;
 update public.government_decisions set leader_approvals = array_append(leader_approvals, (select auth.uid())) where id = p_decision returning * into d;
 select count(*) into approval_count from unnest(d.leader_approvals) as approved_user(user_id) join public.profiles p on p.id = approved_user.user_id where p.role = 'leader';
 if approval_count = 3 then
  update public.government_decisions set status = case when d.vetoed then 'overridden' else 'approved' end where id = p_decision;
  if d.decision_type = 'member_ban' then
   insert into public.bans(user_id, decision_id, reason) values(d.target_user_id, d.id, d.ban_reason)
   on conflict(user_id) do update set decision_id = excluded.decision_id, reason = excluded.reason, banned_at = now();
  end if;
 end if;
end; $$;
create or replace function public.admin_veto(p_decision uuid, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare d public.government_decisions;
begin
 if (select auth.uid()) is null or not private.is_admin() then raise exception 'Only the Administrator may veto.'; end if;
 if char_length(btrim(coalesce(p_reason,''))) < 3 then raise exception 'Please provide a reason of at least 3 characters.'; end if;
 select * into d from public.government_decisions where id = p_decision for update;
 if not found or d.status <> 'approved' then raise exception 'Only an approved decision can be vetoed.'; end if;
 update public.government_decisions set status = 'vetoed', vetoed = true, veto_reason = btrim(p_reason), leader_approvals = '{}' where id = p_decision;
 delete from public.bans where decision_id = p_decision;
end; $$;
revoke all on function public.leader_vote(uuid) from public, anon;
revoke all on function public.admin_veto(uuid,text) from public, anon;
grant execute on function public.leader_vote(uuid) to authenticated;
grant execute on function public.admin_veto(uuid,text) to authenticated;
