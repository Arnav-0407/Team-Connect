begin;

create table team_connect.deleted_servers (server_id text primary key);
revoke all on table team_connect.deleted_servers from public, anon, authenticated;

create function team_connect.remember_deleted_server() returns trigger
language plpgsql set search_path = '' as $$
begin
  insert into team_connect.deleted_servers (server_id) values (old.id) on conflict do nothing;
  return old;
end;
$$;
revoke all on function team_connect.remember_deleted_server() from public, anon, authenticated;

create trigger team_connect_remember_deleted_server after delete on team_connect.records
  for each row when (old.kind = 'server') execute function team_connect.remember_deleted_server();

-- Recover deletions made before they were tracked separately.
insert into team_connect.deleted_servers (server_id)
select distinct event.data->>'serverId'
from team_connect.records event
where event.kind = 'event' and event.data->>'category' = 'Servers'
  and event.data->>'action' = 'Deleted server'
  and jsonb_typeof(event.data->'serverId') = 'string'
  and not exists (
    select 1 from team_connect.records server where server.kind = 'server' and server.id = event.data->>'serverId'
  )
on conflict do nothing;

create or replace function public.team_connect_snapshot() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  person team_connect.accounts;
  admin boolean;
begin
  select * into person from team_connect.accounts where auth_id = auth.uid();
  if not found then raise exception 'This account does not have Team Connect access.' using errcode = '42501'; end if;
  admin := person.role = 'Workspace Admin';

  return jsonb_build_object(
    'account', person.id,
    'authId', person.auth_id,
    'revision', (select revision from public.team_connect_sync where user_id = person.auth_id),
    'deletedServerIds', case when admin then (
      select coalesce(jsonb_agg(distinct d.server_id), '[]'::jsonb)
      from team_connect.records e join team_connect.deleted_servers d on d.server_id = e.data->>'serverId'
      where e.kind = 'event'
        and not exists (select 1 from team_connect.records s where s.kind = 'server' and s.id = d.server_id)
    ) else '[]'::jsonb end,
    'accounts', (select jsonb_object_agg(a.id, jsonb_build_object(
      'name', a.name, 'role', a.role, 'email', case when admin or a.id = person.id then u.email else '' end))
      from team_connect.accounts a join auth.users u on u.id = a.auth_id),
    'records', coalesce((select jsonb_agg(jsonb_build_object(
      'kind', r.kind, 'id', r.id, 'data', case
        when r.kind = 'profile' and r.id <> person.id then r.data - 'email' - 'appearance'
        when r.kind = 'channel' and not admin then (r.data - 'deniedMemberIds') ||
          case when r.data->'deniedMemberIds' ? person.id then '{"locked":true}'::jsonb else '{}'::jsonb end
        else r.data end) order by r.kind, r.id)
      from team_connect.records r
      left join team_connect.records c on r.kind in ('message', 'draft') and c.kind = 'channel'
        and c.id = r.data->>'channelId' and c.data->>'serverId' = r.data->>'serverId'
      where case r.kind
        when 'server' then r.data->'memberIds' ? person.id
        when 'channel' then team_connect.members(r.data->>'serverId') ? person.id
        when 'message' then team_connect.channel_members(c.data) ? person.id
        when 'draft' then r.data->>'owner' = person.id and team_connect.channel_members(c.data) ? person.id
        when 'profile' then true
        when 'help' then admin or r.data->>'authorId' = person.id
        when 'event' then admin else false end), '[]'::jsonb)
  );
end;
$$;

create function public.team_connect_delete_activity_log(server_id text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from team_connect.accounts where auth_id = auth.uid() and role = 'Workspace Admin'
  ) then raise exception 'Workspace administrator access required.' using errcode = '42501'; end if;
  if coalesce(char_length(server_id), 0) not between 1 and 300 then
    raise exception 'Choose a valid server.' using errcode = '22023';
  end if;

  -- Serialize with workspace commits so eligibility and deletion use the same state.
  perform pg_advisory_xact_lock(26318, 1);
  if exists (select 1 from team_connect.records where kind = 'server' and id = $1)
    or not exists (select 1 from team_connect.deleted_servers d where d.server_id = $1) then
    raise exception 'Only logs for deleted servers can be removed.' using errcode = '42501';
  end if;

  delete from team_connect.records where kind = 'event' and data->>'serverId' = $1;
  if found then
    update public.team_connect_sync s set revision = revision + 1
      from team_connect.accounts a where a.auth_id = s.user_id and a.role = 'Workspace Admin';
  end if;
end;
$$;

revoke all on function public.team_connect_delete_activity_log(text) from public, anon, authenticated;
grant execute on function public.team_connect_delete_activity_log(text) to authenticated;

commit;
