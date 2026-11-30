begin;

create function public.team_connect_search_people(search_query text)
returns table(id text, name text, email text)
language plpgsql stable security definer set search_path = '' as $$
declare
  account_id text;
  term text;
begin
  select a.id into account_id from team_connect.accounts a where a.auth_id = auth.uid();
  if not found then raise exception 'This account does not have Team Connect access.' using errcode = '42501'; end if;
  if search_query is null or char_length(search_query) > 254 then
    raise exception 'Enter a name or email address.' using errcode = '22023';
  end if;
  term := lower(btrim(search_query));
  if term = '' then return; end if;

  return query
  with people as (
    select a.id, coalesce(nullif(btrim(p.data->>'name'), ''), a.name) as display_name, u.email::text as address
    from team_connect.accounts a
    join auth.users u on u.id = a.auth_id
    left join team_connect.records p on p.kind = 'profile' and p.id = a.id
    where a.id <> account_id and coalesce(u.email, '') <> ''
  )
  select person.id, person.display_name, person.address from people person
  where strpos(lower(person.display_name), term) > 0 or strpos(lower(person.address), term) > 0
  order by lower(person.display_name), lower(person.address), person.id
  limit 25;
end;
$$;

revoke all on function public.team_connect_search_people(text) from public, anon, authenticated;
grant execute on function public.team_connect_search_people(text) to authenticated;

commit;
