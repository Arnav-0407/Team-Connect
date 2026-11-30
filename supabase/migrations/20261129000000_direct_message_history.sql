begin;

create table team_connect.direct_messages (
  id text primary key,
  author_id text not null references team_connect.accounts(id) on delete cascade,
  recipient_id text not null references team_connect.accounts(id) on delete cascade,
  text text not null check (char_length(btrim(text)) between 1 and 2000),
  created_at timestamptz not null default now(),
  check (author_id <> recipient_id)
);
create index team_connect_direct_messages_author on team_connect.direct_messages (author_id);
create index team_connect_direct_messages_recipient on team_connect.direct_messages (recipient_id);
alter table team_connect.direct_messages enable row level security;
revoke all on table team_connect.direct_messages from public, anon, authenticated;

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
    'directMessages', coalesce((select jsonb_agg(jsonb_build_object(
      'id', m.id, 'authorId', m.author_id, 'authorName', a.name,
      'recipientId', m.recipient_id, 'text', m.text, 'createdAt', m.created_at) order by m.created_at, m.id)
      from team_connect.direct_messages m join team_connect.accounts a on a.id = m.author_id
      where m.author_id = person.id or m.recipient_id = person.id), '[]'::jsonb),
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

commit;
