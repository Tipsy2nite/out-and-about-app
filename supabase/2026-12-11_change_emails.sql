-- =====================================================================
-- Change emails that say exactly what changed
-- Everyone who RSVP'd, guests without an account included, gets one
-- email whenever the host changes a gathering, listing every change.
-- Safe to run more than once. Run after supabase/2026-11-16_event_end_times.sql.
--
--  * Covers the title, date and time, end time, place, description,
--    rain plan, and accessibility details (before: only time and place)
--  * A postponed/moved/cancelled email now also lists any other changes
--    made in the same save (before: those were dropped)
--  * Giving a postponed gathering a new date reschedules it: status goes
--    back to scheduled and everyone gets a "New date" email
--  * Guests now hear when a private-home address changes (they're told
--    to make an account with the same email to see it)
--  * No emails for changes to a gathering that has already happened
-- =====================================================================

-- A postponed gathering that gets a new future date is back on
create or replace function public.oa_events_before_update() returns trigger
language plpgsql as $$
begin
  if new.starts_at is distinct from old.starts_at then
    new.reminder_sent_at := null;
    if old.status = 'postponed' and new.status = 'postponed' and new.starts_at > now() then
      new.status := 'scheduled';
      new.status_note := null;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists oa_events_before_update on public.events;
create trigger oa_events_before_update before update on public.events
  for each row execute function public.oa_events_before_update();

create or replace function public.oa_events_after_update() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  host_name text := coalesce((select display_name from profiles where id = new.host_id), 'The host');
  url text := public.oa_event_url(new.id);
  status_changed boolean := new.status is distinct from old.status
                            or (new.status <> 'scheduled' and new.status_note is distinct from old.status_note);
  rescheduled boolean := old.status = 'postponed' and new.status = 'scheduled' and new.starts_at is distinct from old.starts_at;
  note_html text := case when coalesce(trim(new.status_note), '') = '' then ''
                    else '<p style="margin:12px 0;padding:12px 14px;background:#FDE7C8;border-radius:12px"><strong>Note from ' || public.oa_esc(host_name) || ':</strong> ' || public.oa_esc(left(new.status_note, 300)) || '</p>' end;
  note_text text := case when coalesce(trim(new.status_note), '') = '' then '' else E'\nNote from ' || host_name || ': ' || left(new.status_note, 300) end;
  ch_html text := '';
  ch_text text := '';
  list_html text := '';
  subj text; head text; lead text; kind text;
begin
  -- Nothing to tell anyone about a gathering that's already over
  if not status_changed and old.starts_at < now() and new.starts_at < now() then return new; end if;
  -- Edits to a cancelled gathering don't need an email; un-cancelling does
  if not status_changed and new.status = 'cancelled' then return new; end if;

  -- Collect every change worth knowing about
  if new.title is distinct from old.title then
    ch_html := ch_html || '<li><strong>New name:</strong> ' || public.oa_esc(new.title) || ' (was ' || public.oa_esc(old.title) || ')</li>';
    ch_text := ch_text || E'\n- New name: ' || new.title || ' (was ' || old.title || ')';
  end if;
  if new.starts_at is distinct from old.starts_at then
    ch_html := ch_html || '<li><strong>New date and time:</strong> ' || public.oa_esc(public.oa_when(new.starts_at))
               || ' (was ' || public.oa_esc(public.oa_when(old.starts_at)) || ')</li>';
    ch_text := ch_text || E'\n- New date and time: ' || public.oa_when(new.starts_at) || ' (was ' || public.oa_when(old.starts_at) || ')';
  end if;
  if new.ends_at is distinct from old.ends_at then
    ch_html := ch_html || '<li><strong>Ends:</strong> '
               || case when new.ends_at is null then 'no set end time' else public.oa_esc(public.oa_when(new.ends_at)) end || '</li>';
    ch_text := ch_text || E'\n- Ends: ' || case when new.ends_at is null then 'no set end time' else public.oa_when(new.ends_at) end;
  end if;
  if new.area_label is distinct from old.area_label or new.lat is distinct from old.lat or new.lng is distinct from old.lng then
    ch_html := ch_html || '<li><strong>New place:</strong> ' || public.oa_esc(new.area_label)
               || case when new.area_label is distinct from old.area_label then ' (was ' || public.oa_esc(old.area_label) || ')'
                       else ' (the meeting spot on the map moved)' end || '</li>';
    ch_text := ch_text || E'\n- New place: ' || new.area_label
               || case when new.area_label is distinct from old.area_label then ' (was ' || old.area_label || ')'
                       else ' (the meeting spot on the map moved)' end;
  end if;
  if new.rain_plan is distinct from old.rain_plan or new.rain_plan_note is distinct from old.rain_plan_note then
    ch_html := ch_html || '<li><strong>Rain plan:</strong> ' || public.oa_esc(new.rain_plan)
               || case when coalesce(trim(new.rain_plan_note), '') = '' then '' else ' – ' || public.oa_esc(left(new.rain_plan_note, 200)) end || '</li>';
    ch_text := ch_text || E'\n- Rain plan: ' || new.rain_plan
               || case when coalesce(trim(new.rain_plan_note), '') = '' then '' else ' - ' || left(new.rain_plan_note, 200) end;
  end if;
  if new.access_entry is distinct from old.access_entry or new.access_shade is distinct from old.access_shade
     or new.access_restrooms is distinct from old.access_restrooms or new.access_noise is distinct from old.access_noise
     or new.access_notes is distinct from old.access_notes then
    ch_html := ch_html || '<li><strong>Accessibility details updated:</strong> entry ' || public.oa_esc(lower(new.access_entry))
               || ', shade ' || public.oa_esc(lower(new.access_shade)) || ', restrooms ' || public.oa_esc(lower(new.access_restrooms))
               || ', noise ' || public.oa_esc(lower(new.access_noise)) || '</li>';
    ch_text := ch_text || E'\n- Accessibility details updated: entry ' || lower(new.access_entry) || ', shade ' || lower(new.access_shade)
               || ', restrooms ' || lower(new.access_restrooms) || ', noise ' || lower(new.access_noise);
  end if;
  if new.description is distinct from old.description then
    ch_html := ch_html || '<li><strong>The description was updated.</strong> Open the gathering to read it.</li>';
    ch_text := ch_text || E'\n- The description was updated. Open the gathering to read it.';
  end if;
  if ch_html <> '' then list_html := '<ul style="margin:12px 0 0;padding-left:20px">' || ch_html || '</ul>'; end if;

  if status_changed then
    kind := 'status';
    if new.status = 'cancelled' then
      subj := 'Cancelled: ' || new.title; head := 'This gathering is cancelled';
      lead := host_name || ' cancelled ' || new.title || ', which was set for ' || public.oa_when(new.starts_at) || '.';
    elsif new.status = 'postponed' then
      subj := 'Postponed: ' || new.title; head := 'This gathering is postponed';
      lead := host_name || ' postponed ' || new.title || ' (it was set for ' || public.oa_when(old.starts_at) || '). We''ll email you when there''s a new date.';
    elsif new.status = 'moved' then
      subj := 'Moved: ' || new.title; head := 'This gathering moved';
      lead := host_name || ' moved ' || new.title || ' on ' || public.oa_when(new.starts_at) || ' to a backup spot.';
    elsif rescheduled then
      subj := 'New date: ' || new.title; head := 'It''s rescheduled!';
      lead := host_name || ' set a new date for ' || new.title || ': ' || public.oa_when(new.starts_at) || '. Your RSVP still stands.';
    elsif ch_html <> '' then
      subj := 'Back on: ' || new.title; head := 'Good news: it''s back on';
      lead := new.title || ' is back on for ' || public.oa_when(new.starts_at) || ', with a few changes.';
    else
      subj := 'Back on: ' || new.title; head := 'Good news: it''s back on';
      lead := new.title || ' is happening as planned on ' || public.oa_when(new.starts_at) || '.';
    end if;
    if ch_html <> '' and new.status <> 'cancelled' and not rescheduled then
      lead := lead || ' Also changed:';
    end if;
    -- A cancelled gathering's other edits don't matter; a reschedule's lead already has the date
    if new.status = 'cancelled' then list_html := ''; ch_text := ''; end if;
  elsif ch_html <> '' then
    kind := 'details';
    subj := 'Plans changed: ' || new.title; head := 'Plans changed';
    lead := host_name || ' updated ' || new.title || ':';
  else
    return new;   -- only behind-the-scenes fields changed (tags, size, category...)
  end if;

  perform public.oa_queue_guests(new.id, new.host_id, kind, subj, head,
    '<p style="margin:0">' || public.oa_esc(lead) || '</p>' || list_html || note_html,
    lead || ch_text || note_text,
    case when new.status = 'cancelled' then 'See the gathering' else 'See the latest' end, url);
  return new;
end $$;
drop trigger if exists oa_events_after_update on public.events;
create trigger oa_events_after_update after update on public.events
  for each row execute function public.oa_events_after_update();

-- Private address changed: members see it on the page; guests get told
-- the address changed and how to see it
create or replace function public.oa_address_after_update() returns trigger
language plpgsql security definer set search_path = public as $$
declare e record; g public.guest_rsvps;
begin
  if new.address is not distinct from old.address then return new; end if;
  select id, title, host_id, status, starts_at into e from events where id = new.event_id;
  if e.id is null or e.status = 'cancelled' or e.starts_at < now() then return new; end if;
  -- Members who are going (oa_queue_guests skips guests for this subject)
  perform public.oa_queue_guests(e.id, e.host_id, 'details', 'New address: ' || e.title, 'The address changed',
    '<p style="margin:0">The host updated the address for <strong>' || public.oa_esc(e.title) || '</strong>. Open the gathering to see it (it''s only shown to people who RSVP''d).</p>',
    'The host updated the address for ' || e.title || '. Open the gathering to see it.', 'See the new address', public.oa_event_url(e.id));
  -- Guests
  for g in select * from guest_rsvps where event_id = e.id loop
    perform public.oa_queue_guest(g, 'details', 'Address changed: ' || e.title, 'The address changed',
      '<p style="margin:0">The host moved <strong>' || public.oa_esc(e.title) || '</strong> to a different home address. '
        || 'Private-home addresses are only shown to members, so make a free account with this same email to see the new one.</p>',
      'The host moved ' || e.title || ' to a different home address. Make a free account with this same email to see it.',
      'Make my free account', 'https://outandaboutsocial.net/#/signin');
  end loop;
  return new;
end $$;
drop trigger if exists oa_address_after_update on public.event_locations;
create trigger oa_address_after_update after update on public.event_locations
  for each row execute function public.oa_address_after_update();
