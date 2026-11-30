begin;

create function public.team_connect_send_direct_message(message_id text, sender_id text, recipient_id text, message_text text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  sender team_connect.accounts;
  recipient team_connect.accounts;
  saved team_connect.direct_messages;
  body text := regexp_replace(message_text, '^[[:space:]]+|[[:space:]]+$', '', 'g');
begin
  select * into sender from team_connect.accounts a where a.auth_id = auth.uid();
  if not found or sender.id is distinct from sender_id then
    raise exception 'The signed-in account changed. Sign in again.' using errcode = '42501';
  end if;
  if coalesce(char_length(message_id), 0) not between 1 and 250
    or coalesce(char_length(recipient_id), 0) not between 1 and 300 or recipient_id = sender.id then
    raise exception 'Choose a valid direct-message recipient.' using errcode = '22023';
  end if;
  if coalesce(char_length(body), 0) not between 1 and 2000 then
    raise exception 'Enter a message of 1–2,000 characters.' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(26318, 1);
  select * into recipient from team_connect.accounts a where a.id = recipient_id;
  if not found then raise exception 'Choose a valid direct-message recipient.' using errcode = '22023'; end if;

  insert into team_connect.direct_messages (id, author_id, recipient_id, text)
    values (message_id, sender.id, recipient.id, body)
    on conflict (id) do nothing returning * into saved;
  if found then
    update public.team_connect_sync s set revision = s.revision + 1 where s.user_id in (sender.auth_id, recipient.auth_id);
  else
    select * into saved from team_connect.direct_messages m where m.id = message_id;
    if saved.author_id is distinct from sender.id or saved.recipient_id is distinct from recipient.id or saved.text is distinct from body then
      raise exception 'This message ID is already in use.' using errcode = '23505';
    end if;
  end if;

  return jsonb_build_object('id', saved.id, 'authorId', saved.author_id, 'authorName', sender.name,
    'recipientId', saved.recipient_id, 'text', saved.text, 'createdAt', saved.created_at);
end;
$$;

revoke all on function public.team_connect_send_direct_message(text, text, text, text) from public, anon, authenticated;
grant execute on function public.team_connect_send_direct_message(text, text, text, text) to authenticated;

commit;
