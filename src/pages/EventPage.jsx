import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { supabase } from '../lib/supabase.js';
import { useAuth } from '../lib/auth.jsx';
import { TINTS } from '../lib/constants.js';
import { eventDateParts, eventEndMs, timeRange } from '../lib/format.js';
import WeatherBox from '../components/WeatherBox.jsx';
import ReportButton from '../components/ReportButton.jsx';
import ReviewBox from '../components/ReviewBox.jsx';
import Avatar from '../components/Avatar.jsx';
import { HostRating } from '../components/Stars.jsx';
import GuestRsvp from '../components/GuestRsvp.jsx';
import { trackCustom } from '../lib/pixel.js';
import ShareInvite from '../components/ShareInvite.jsx';

const STATUS_TEXT = { moved: 'Moved', postponed: 'Postponed', cancelled: 'Cancelled' };

export default function EventPage() {
  const { id } = useParams();
  const { user, profile } = useAuth();
  const nav = useNavigate();
  const [ev, setEv] = useState(undefined);
  const [stats, setStats] = useState({ going: 0, first_timers: 0 });
  const [going, setGoing] = useState(false);
  const [requested, setRequested] = useState(false);
  const [requests, setRequests] = useState([]);
  const [address, setAddress] = useState(null);
  const [guests, setGuests] = useState([]);
  const [guestRsvps, setGuestRsvps] = useState([]);
  const [familiar, setFamiliar] = useState([]);
  const [trusted, setTrusted] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [hostRating, setHostRating] = useState(null);

  const load = useCallback(async () => {
    const { data } = await supabase.from('events')
      .select('*, host:profiles!events_host_id_fkey(id, display_name, verified, avatar_url)').eq('id', id).maybeSingle();
    setEv(data ?? null);
    if (!data) return;
    const { data: hr } = await supabase.rpc('host_ratings', { hids: [data.host_id] });
    setHostRating(hr?.[0] ?? null);
    const { data: s } = await supabase.rpc('event_stats', { eid: id });
    if (s?.[0]) setStats(s[0]);
    if (user) {
      const [{ data: r }, { data: loc }, { data: g }, { data: f }, { data: p }] = await Promise.all([
        supabase.from('rsvps').select('event_id, status').eq('event_id', id).eq('user_id', user.id).maybeSingle(),
        supabase.from('event_locations').select('address').eq('event_id', id).maybeSingle(),
        supabase.rpc('event_guests', { eid: id }),
        supabase.rpc('familiar_faces', { eid: id }),
        supabase.from('profile_private').select('trusted_contact_email').eq('user_id', user.id).maybeSingle(),
      ]);
      setGoing(r?.status === 'going');
      setRequested(r?.status === 'requested');
      setAddress(loc?.address ?? null);
      setGuests(g || []);
      setFamiliar(f || []);
      setTrusted(p?.trusted_contact_email || '');
      if (data.host_id === user.id) {
        const [{ data: gr }, { data: rq }] = await Promise.all([
          supabase.rpc('event_guest_rsvps', { eid: id }),
          supabase.rpc('event_requests', { eid: id }),
        ]);
        setGuestRsvps(gr || []);
        setRequests(rq || []);
      }
    }
  }, [id, user]);

  useEffect(() => { load(); }, [load]);

  if (ev === undefined) return <p className="pad muted">Loading…</p>;
  if (ev === null) return <div className="pad empty"><h2>This gathering isn't here anymore.</h2><Link to="/" className="btn btn-primary">Back to Explore</Link></div>;

  const d = eventDateParts(ev.starts_at);
  const isHost = user && ev.host_id === user.id;
  const cancelled = ev.status === 'cancelled';
  const startedAgo = Date.now() - new Date(ev.starts_at).getTime();
  const ended = Date.now() > eventEndMs(ev);
  const approval = !ev.open_invite; // the host approves each guest
  const freeEvent = ev.listing_type === 'free_event'; // a Free in Austin listing, not run by the person who listed it
  const canReview = !freeEvent && user && going && !isHost && !cancelled && startedAgo >= 3600000 && startedAgo <= 30 * 86400000;

  const toggleRsvp = async () => {
    if (!user) return nav('/signin', { state: { from: `/events/${id}` } });
    if (!profile) return nav('/welcome', { state: { from: `/events/${id}` } });
    setBusy(true); setMsg('');
    const { error } = going || requested
      ? await supabase.from('rsvps').delete().eq('event_id', id).eq('user_id', user.id)
      : await supabase.from('rsvps').insert({ event_id: id });
    if (error) setMsg(`That didn't go through: ${error.message}`);
    else if (!going && !requested) trackCustom('RSVP');
    await load();
    setBusy(false);
  };

  const decide = async (guestId, approve, name) => {
    if (!approve && !window.confirm(`Decline ${name}? They'll get a kind note that it didn't work out this time.`)) return;
    setBusy(true); setMsg('');
    const { error } = approve
      ? await supabase.from('rsvps').update({ status: 'going' }).eq('event_id', id).eq('user_id', guestId)
      : await supabase.from('rsvps').delete().eq('event_id', id).eq('user_id', guestId);
    if (error) setMsg(`That didn't go through: ${error.message}`);
    await load();
    setBusy(false);
  };

  const setStatus = async (status) => {
    const note = status === 'scheduled' ? null : window.prompt('Add a short note for guests (where it moved, the new date, or why):') || null;
    await supabase.from('events').update({ status, status_note: note }).eq('id', id);
    load();
  };

  const remove = async () => {
    if (!window.confirm('Delete this gathering for everyone? This can\'t be undone.')) return;
    await supabase.from('events').delete().eq('id', id);
    nav('/');
  };

  const street = address || ev.address; // private address (RSVP'd only) or a public spot's address
  const where = street ? (ev.is_private_location ? street : `${ev.area_label}, ${street}`) : ev.area_label;
  const directions = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(street || `${ev.lat},${ev.lng}`)}`;
  const shareBody = encodeURIComponent(`I'm going to "${ev.title}" on ${d.long}, ${timeRange(ev.starts_at, ev.ends_at)}, at ${where}. Hosted by ${ev.host?.display_name || 'an Out & About host'}. Link: ${window.location.href}`);
  const shareHref = `mailto:${trusted}?subject=${encodeURIComponent('Where I\'ll be: ' + ev.title)}&body=${shareBody}`;

  return (
    <article className="event">
      <header className="event-head" style={{ background: TINTS[ev.category] }}>
        <Link to={freeEvent ? '/free' : '/'} className="back">{freeEvent ? 'Free in Austin' : 'Back'}</Link>
        <p className="kind">{ev.category} · {ev.size}{ev.audience !== 'everyone' ? ` · For ${ev.audience}` : ''}{approval ? ' · Host approves guests' : ''}{freeEvent ? ' · Free Austin event' : ''}</p>
        <h1>{ev.title}</h1>
        {ev.status !== 'scheduled' && (
          <p className="status-banner"><strong>{STATUS_TEXT[ev.status]}.</strong> {ev.status_note}</p>
        )}
      </header>

      <div className="event-body">
        <div className="event-main">
          <p className="big">{d.long} · {timeRange(ev.starts_at, ev.ends_at)}</p>
          <div>
            {ev.is_private_location && !address
              ? <><p className="big">{ev.area_label}, general area</p><p className="muted">{approval ? (requested ? 'The exact address unlocks once the host approves you.' : 'The host approves each guest. The exact address unlocks once you\'re approved.') : 'The exact address unlocks when you RSVP.'}</p></>
              : <>
                  <p className="big">{ev.is_private_location ? street : ev.area_label}</p>
                  {!ev.is_private_location && ev.address && ev.address !== ev.area_label && <p className="addr-line">{ev.address}</p>}
                  <p className="muted">{ev.is_private_location ? 'Private address. Please keep it to yourself.' : 'Public spot'} · <a href={directions} target="_blank" rel="noopener noreferrer">Get directions</a></p>
                </>}
          </div>

          {freeEvent && (
            <section className="panel panel-free">
              <p className="small"><strong>Free community event.</strong> Listed on Out &amp; About so you can find it and see who's going. It's run by the organizers, not by the person who listed it.</p>
              {ev.source_url && <p><a className="btn btn-outline btn-sm" href={ev.source_url} target="_blank" rel="noopener noreferrer">Official event info</a></p>}
            </section>
          )}

          {ev.host && (
            <Link to={`/people/${ev.host.id}`} className="row-card">
              <Avatar name={ev.host.display_name} url={ev.host.avatar_url} />
              <span><span className="muted small">{freeEvent ? 'Listed by' : 'Hosted by'}</span><br /><strong>{ev.host.display_name}</strong><br />
                {!freeEvent && <><HostRating rating={hostRating} /><br /></>}
                <span className="small">{ev.host.verified ? 'Verified host' : 'Not verified yet'}</span></span>
            </Link>
          )}

          {canReview && <ReviewBox event={ev} onSaved={load} />}

          {ev.description && <p className="prose">{ev.description}</p>}
          {ev.tags.length > 0 && <div className="chips">{ev.tags.map((t) => <span key={t} className="pill">{t}</span>)}</div>}

          {!isHost && ended && <p className="muted">This gathering has wrapped up.</p>}
          {!isHost && !ended && !user && <GuestRsvp event={ev} disabled={cancelled} onChange={load} />}
          {!isHost && !ended && user && (
            <>
              <button type="button" className={going || requested ? 'btn btn-dark btn-wide' : 'btn btn-primary btn-wide'} onClick={toggleRsvp} disabled={busy || (cancelled && !going && !requested)}>
                {cancelled ? 'This gathering is cancelled'
                  : going ? "You're in! (tap to cancel your RSVP)"
                  : requested ? 'Request sent (tap to take it back)'
                  : approval ? 'Ask to join' : "I'm going"}
              </button>
              {approval && !going && !cancelled && (
                <p className="small muted">{requested
                  ? 'The host will look at your profile and approve or decline. We\'ll email you either way.'
                  : 'This host approves each guest. They\'ll see your profile, so make sure it says a little about you.'}</p>
              )}
            </>
          )}
          {msg && <p className="error">{msg}</p>}
          {!ended && !cancelled && <ShareInvite event={ev} when={`${d.long}, ${timeRange(ev.starts_at, ev.ends_at)}`} className={isHost ? 'btn btn-primary btn-wide' : 'btn btn-outline btn-wide'} />}

          {isHost && (
            <section className="panel">
              <h3>You're hosting</h3>
              {approval && (
                <div className="requests">
                  <p className="small"><strong>{requests.length === 0 ? 'No one waiting for approval' : `${requests.length} waiting for approval`}</strong>
                    {' '}· You approve each guest. Only approved guests see the {ev.is_private_location ? 'address and ' : ''}guest list.</p>
                  {requests.length > 0 && (
                    <ul className="request-list">
                      {requests.map((r) => (
                        <li key={r.user_id} className="request-row">
                          <Link to={`/people/${r.user_id}`} className="request-who">
                            <Avatar name={r.display_name} url={r.avatar_url} />
                            <span><strong>{r.display_name}</strong>{r.verified ? ' · Verified' : ''}{r.area ? <><br /><span className="small muted">{r.area}</span></> : null}</span>
                          </Link>
                          <span className="request-actions">
                            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => decide(r.user_id, true, r.display_name)}>Approve</button>
                            <button type="button" className="linkish" disabled={busy} onClick={() => decide(r.user_id, false, r.display_name)}>Decline</button>
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              <p className="small">Changing plans updates this page and emails every guest.</p>
              <p><Link to={`/host/${ev.id}/edit`} className="btn btn-sm">Edit details</Link></p>
              <div className="chips">
                <button type="button" className="chip" onClick={() => setStatus('moved')}>Moved to backup spot</button>
                <button type="button" className="chip" onClick={() => setStatus('postponed')}>Postpone</button>
                <button type="button" className="chip" onClick={() => setStatus('cancelled')}>Cancel</button>
                {ev.status !== 'scheduled' && <button type="button" className="chip" onClick={() => setStatus('scheduled')}>Back on as planned</button>}
              </div>
              <button type="button" className="linkish danger" onClick={remove}>Delete gathering</button>
            </section>
          )}
        </div>

        <div className="event-side">
          <WeatherBox event={ev} />

          <section className="panel">
            <h3>Who's going</h3>
            <p><strong>{stats.going} going</strong> · {stats.first_timers} first-timers. You won't be the only new face.</p>
            {familiar.length > 0 && (
              <p className="small"><strong>{familiar.map((f) => `${f.display_name} from ${f.circle_name}`).join(', ')}</strong></p>
            )}
            {(going || isHost) && guests.length > 0 && (
              <ul className="guest-list">
                {guests.map((g) => <li key={g.user_id}><Link to={`/people/${g.user_id}`}>{g.display_name}</Link>{g.verified ? ' · Verified' : ''}</li>)}
              </ul>
            )}
            {isHost && guestRsvps.length > 0 && (
              <>
                <p className="small"><strong>Guests without an account</strong></p>
                <ul className="guest-list">
                  {guestRsvps.map((g, i) => <li key={i}>{g.name} · Guest</li>)}
                </ul>
              </>
            )}
            {!going && !isHost && <p className="small muted">{approval ? 'Once the host approves you, you\'ll see who else is coming.' : 'RSVP to see who else is coming.'}</p>}
            {profile?.hide_from_guest_lists && <p className="small muted">You're hidden from guest lists.</p>}
          </section>

          <section className="panel">
            <div className="row-between"><h3>Access &amp; comfort</h3>
              <span className={ev.access_entry === 'Step-free' ? 'pill pill-dark' : 'pill'}>{ev.access_entry}</span></div>
            <dl className="access">
              <div><dt>Shade</dt><dd>{ev.access_shade}</dd></div>
              <div><dt>Restrooms</dt><dd>{ev.access_restrooms}</dd></div>
              <div><dt>Noise</dt><dd>{ev.access_noise}</dd></div>
            </dl>
            {ev.access_notes && <p className="small">{ev.access_notes}</p>}
            <p className="small muted">Details come from the host. Report anything that's wrong so it gets fixed.</p>
          </section>

          <section className="panel panel-safe">
            <h3>Safety</h3>
            {!freeEvent && <p className="small">{ev.host?.verified ? 'Verified host: identity confirmed by our team.' : 'Host not verified yet. Stick to public spots and bring a friend.'}</p>}
            {freeEvent && <p className="small">This is a public event run by its organizers. Check the official page for last-minute changes.</p>}
            {!freeEvent && <p className="small">{hostRating?.review_count > 0
              ? `${ev.host?.display_name || 'This host'} has ${hostRating.review_count} review${Number(hostRating.review_count) === 1 ? '' : 's'} from past guests. Read them on their profile.`
              : 'This host has no reviews yet. First-time hosts are welcome, so bring a friend if you like.'}</p>}
            <p className="small">{ev.is_private_location
              ? (approval ? 'Private home. The host approves each guest, and only approved guests see the address.' : 'Private home. The address is only shown to people who RSVP.')
              : (approval ? 'Public place. The host approves each guest.' : 'Public place, open to everyone.')}</p>
            {user && <a className="btn btn-outline btn-sm" href={shareHref}>Tell a friend where you'll be</a>}
            <ReportButton targetType="event" targetId={ev.id} label="Report this gathering" />
          </section>
        </div>
      </div>
    </article>
  );
}
