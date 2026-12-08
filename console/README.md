# School Bell Console

Bell schedules and announcements for UniFi Protect AI Speakers. Local-first:
the whole system (web UI + scheduler worker + SQLite) runs on one always-on
machine on the school LAN, so bells keep ringing when the internet doesn't.

Two supervised processes share one SQLite database:

- **web** — Next.js staff UI and manual playback, with a worker handoff for WebRTC recordings
- **worker** — scheduler (claim loop 1s, health poll 30s, firmware watch 1h,
  horizon re-materialize 6h, daily backup + pruning)

Playback goes through UniFi Protect three ways:

- **Webhook cues** (scheduled bells, preset sounds): the official Integration
  API triggers an Alarm Manager automation by webhook ID. The automation in
  Protect owns the sound file and speaker targeting. Reliable, ~30ms on LAN,
  and the only method with a real delivery result — **keep bells here**.
- **TTS cues / typed announcements**: the private `automations/run` dry-run
  (`PLAY_TEXT_ON_SPEAKER`). Undocumented — the worker watches the Protect
  version and flags TTS for re-validation after console updates.
- **Uploaded audio** (`PROTECT_TALKBACK_AUDIO`): staff upload an MP3/WAV and it
  is streamed to the speakers over Protect's talkback WebSocket (AAC-ADTS,
  24kHz mono, 400ms arm delay, frames paced 42.667ms — see
  `../phase0/TALKBACK-EXPERIMENT.md` for how this was derived). Needs `ffmpeg`
  on the host. **Best-effort by nature**: the talkback channel is write-only,
  so a success means "transmitted", never "played". Good for announcements a
  human is listening to; wrong for unattended bells.
  With `PROTECT_TALKBACK_DIRECT=true` the session is still opened through
  Protect, but the audio frames go straight to each speaker (UDP 7004) rather
  than through Protect's relay, which drops audio whenever Protect's main
  thread pauses (it forces a garbage collection every five minutes). Only for
  a console on the speakers' own network — see `.env.example`. Repeating
  alerts and drill sounds have their own switch,
  `PROTECT_TALKBACK_DIRECT_LOOPS`, to be turned on after a practice drill has
  been heard playing that way.
  With `PROTECT_TALKBACK_RTC=true`, streamed recordings use UniFi Core’s
  WebRTC data channels. `PROTECT_TALKBACK_RTC_LOOPS=true` separately enables
  repeating recorded alerts and drills. Both default to off. Use data channels
  only. A media track previously stalled Core until its watchdog restarted it.

  With both WebRTC switches off, bells use the established stored, relay or
  direct playback paths and their usual retry and speaker-release timing.
  With WebRTC enabled, the worker coordinates recorded emergencies. A switch
  between already-playing rooms continues on their buffered clock. When a
  replacement adds rooms, the sender gives them up to one second from channel
  takeover to join the shared start. Ready rooms begin together. A late room
  starts at the beginning of the announcement after its own connection and
  startup wait. For a repeating alert, that room plays the opening announcement
  in full and joins the group's next repetition.
  The worker keeps a channel for a successor only if it can use WebRTC in
  that room. Play once can finish when the repeat's time limit expires.
  Explicitly stopping or replacing that repeat interrupts the one-time recording.

  The sender waits one second on a fresh channel, sends about 400 ms ahead
  and allows 950 ms for the ending to drain. Queued sound can still be heard
  after Stop or replacement. During a switch the old source can continue for
  up to 250 ms while the new recording encodes. If that takes longer, the
  sender can fill the gap with silence for up to four seconds. A slow encode,
  a disconnected room or a fresh connection can therefore delay the start.

  A failed peer or unopened channel falls back to Protect’s relay, where
  stutter can return. A peer setup failure also suppresses new attempts for
  five minutes. If a channel opens and then refuses audio, the sender retries
  that room once before using the relay. A partially sent one-time recording
  is never automatically replayed. A room that drops mid-alert
  resumes at the group's current audio frame, including any quiet gap. It hears
  the next announcement in full. During drills, it reconnects near the next
  spoken drill label. If setup misses that label and the next is more than two
  seconds away, it plays one complete labeled announcement and aligns the
  following repetition. Activity shows rooms in recovery.

  At the end of a WebRTC stream the console closes the channel and posts
  `stop-stream` to Protect for that speaker. An emergency that takes over the
  same channel also takes over its eventual release. The web and worker
  processes coordinate releases per speaker through SQLite. An unanswered
  release is logged with the speaker ID. Listening and Protect's
  `stopSinkStream` log entry verify the result at the school.

  The bridge is undocumented. After a UniFi OS, Protect or speaker update,
  recheck compatibility. `npx tsx scripts/talkback-rtc.ts` checks signalling
  only. Before enabling emergency use, verify audible beginnings and endings,
  a fresh start during collection, both interruption buttons, Stop, immediate
  reuse, a lost room and a full-length drill on the actual console.

**Bells from the speakers' own storage** (`PROTECT_STORED_PLAYBACK=true`,
Protect 7.4 or later, off by default). A scheduled bell that is an uploaded
recording can ring from a copy of the sound each speaker keeps itself: the
worker uploads the sound to Protect (re-encoded as a mono MP3 under Protect's
1 MB limit) and adds it to every speaker's list, and at bell time each speaker
is told to play its own copy. Nothing is streamed, so Protect's five-minute
pause cannot interrupt the bell, and — unlike a stream — every speaker answers
the command, so Activity records which speakers accepted. The rules:

- Only scheduled bells, and manual plays of a bell's sound. Emergency alerts,
  drills and announcements always stream.
- Before every bell the console asks Protect for its version and for each
  speaker's list of stored sounds, and gives it four seconds to answer.
  Protect answers "ok" and plays nothing for a sound a speaker was never
  given, so the bell is streamed instead whenever a speaker lacks the copy,
  was given it or reconnected less than a minute ago (it may still be
  downloading), or Protect does not answer in time.
- A speaker that accepted the bell is never asked again. One that definitely
  refused is asked once more, alone, two seconds later — but only when every
  first answer was clear and prompt. If any answer was unclear (Protect gave
  up waiting, or the connection dropped) nothing is repeated and the bell is
  recorded as DELIVERY_UNCERTAIN; if an answer took seconds, nothing is
  repeated either, since a second try would ring one room long after the
  rest. If every speaker refuses twice, the bell is streamed.
- `PROTECT_STORED_PLAYBACK_TESTED="<Protect version>/<speaker firmware>"` names
  the versions it was last heard working on. The calls are undocumented: when
  Protect or a speaker runs anything else, bells are streamed and Activity
  says why, until someone listens again and updates the setting.
- Up to four bell sounds are kept on the speakers; replacing a bell's audio
  replaces its copy within ten minutes (the bell is streamed meanwhile). The
  worker changes the speakers' lists only while nothing is playing or due: it
  claims the speakers as a sound would, sends its changes in the first second
  and a half of that claim, and stops at once if an alert or anything else
  takes the speakers. Whatever is left is done on its next pass, a minute
  later. It removes only files it has on record as its own uploads, and keeps
  that record until every one of them is gone from Protect.

Triggers come back the other way too: **keychain remotes** (UniFi USL fobs).
Admins map fob buttons to console actions on the Remotes page and the console
auto-provisions matching alarms in UniFi OS's v2 Alarm Manager
(`POST /api/v2/alarms/protect`, local-admin session auth) — one alarm per
button + press type, each firing a bearer-authenticated webhook back to
`/api/fob-hooks/<mapping>`. A worker loop reconciles drift (deleted or
hand-edited alarms are recreated within 15 minutes); presses dispatch as a
locked-down `keychain-remote` service user, dedupe within 2s, and are audited.
Emergency alerts can only start from a long or double press — never a single
tap. Measured NVR→console webhook latency: 15–50ms on LAN.

**Combined announcements.** A cue can be several recordings chained in order —
an attention chime, then a spoken message — spliced by ffmpeg into ONE talkback
stream at play time, so there is no gap between the parts (Sounds → New →
*Combined announcement*). They are ordinary cues: playable from the
Announcements tiles, usable as emergency cues, drill steps, the drill
announcement, and repeating alerts. Parts must be recordings — spoken (TTS)
text is rendered by Protect itself and cannot enter a talkback stream; record
the words instead (which also has no 120-character limit).

The interface follows the viewer's system light/dark setting by default, with a
toggle at the bottom of the sidebar (Light / Dark / Auto) remembered per browser.

**Today's schedule.** Overview is the school office's day-of command center: it
shows the effective plan, every bell's current result, the next bell and its
countdown, and a plain-language readiness result. Administrators can skip the
next bell, delay it by 5 or 10 minutes, undo that change, or switch the rest of
today to another saved plan. Every change is audited. Skip and delay decisions
are stored as one-day schedule overrides, so the worker's periodic horizon
rebuild cannot quietly erase them; a change within 10 seconds of a bell is
refused, and a delay that would overlap the following bell is refused.
The adjacent pause control can resume at a specific school-clock time as well
as after a duration or at the end of the day.

Readiness includes a five-second worker heartbeat. The web process can still
reach Protect for manual announcements when unattended bells are unavailable. Staff see “Today is ready” or a direct support message rather
than internal worker or materialization terminology.

Staff can also **record a spoken announcement in the browser** (Announcements →
Speak an announcement): record, listen back, then send. Recordings are streamed
through the same talkback path and are discarded unless explicitly saved to the
library. **Requires a secure origin** — browsers block microphone access over
plain HTTP except on localhost, so this works on the console machine itself and
on any device once the box is served over HTTPS. The phone app below needs
HTTPS for the same reason.

**Staff phone app.** `/m` is a cut-down view built for a phone: the saved
announcement tiles, the emergency tiles, the typed message, and the Stop bar —
nothing else. Staff open `https://<host>/m` once and add it to their home
screen (iPhone: Safari → Share → *Add to Home Screen*; Android: Chrome → ⋮ →
*Add to Home screen*), after which it launches like an app. Two things to
know: it needs the console served over **HTTPS** (browsers refuse to install
from plain HTTP), and on an iPhone the installed app has its own sign-in — the
first launch asks for a password even if Safari is already signed in, and then
stays signed in for as long as it is used. Off the school network the app
shows a plain "can't reach the console" page instead of a browser error.
Nothing is cached: what you see is always live. Deliberately left out:
recording with the microphone, the schedule, and drills — the full console is
one tap away at the bottom of the page, and "Phone view" in the sidebar leads
back.

**Repeating emergency alerts.** An emergency announcement can be set to repeat
until stopped (Announcements → Emergency → press and hold → *Repeat until
stopped*). The loop runs in the worker, not the browser, so it continues if the
person who started it closes their laptop, and a red bar appears on every page
with a **Stop alert** button. Deliberate choices: **any** signed-in user can
stop it (an alert nobody can silence is its own hazard), it **auto-stops** after
15 minutes as a backstop, the interval is never shorter than the sound itself,
and the alert's life is written to Activity (recorded alerts stream
continuously, so one row covers the stream with its repetition count).

**A recorded alert also plays as one continuous stream**: the repeat gap is
rendered as silence inside the stream rather than paid as session teardown, and
**Stop alert actually silences the speaker** — the stream checks for the stop
every frame, measured at ~0.3s from click to silence, instead of letting a
20-second announcement play out. If the stream dies the worker starts a new one
within a tick: an emergency keeps trying until stopped.

> This is not a fire alarm. Fire detection and evacuation signalling is
> certified life-safety equipment with its own supervision and power. Use these
> alerts for lockdown, shelter-in-place, reunification, and all-clear
> announcements — not as a substitute for the building's alarm system.

**Drill sequences.** A drill is a saved script of sounds and pauses that plays
itself — for example *lockdown tone repeating for 4 minutes → 5 minutes quiet →
all clear*. Staff pick one on the Drills page, hold to arm, confirm, and the
worker runs it. The step cursor lives in the database with absolute timestamps,
so a five-minute pause survives a page close and a worker restart. An amber bar
(deliberately **not** the red of a real alert) shows the current step on every
page, with **Stop drill**.

A PLAY step can **keep sounding for a set time** — *"sound the alarm for four
minutes"* — because a real alert repeats until stopped, and a drill that plays
the tone once does not rehearse what staff will actually hear. There is no
interval to configure: the alarm repeats back to back for as long as you set,
and staff choose one number instead of two. A step with no time set plays once.

Between two consecutive soundings the drill tag is **shared** — it closes one
and opens the next — so every sound still has the tag immediately before and
after it, without the announcement being said twice over at each boundary. N
soundings produce N+1 tags. The editor shows roughly how many times the alarm
will be heard.

**When the announcement and the sound are both recordings, a sounding phase
plays as ONE looped talkback session** — tag, alert, tag, alert… for the whole
phase, with no session boundaries and therefore no gaps anywhere (verified on
hardware: an 11-cycle 4-minute phase measured zero dead air). This is a
correctness fix, not an optimisation: a speaker needs ~7s to release a talkback
session (measured floor in `../phase0/TALKBACK-EXPERIMENT.md`), so anything
built from per-sounding sessions must either leave that silence between
soundings or lose the opening of the next one. If the socket dies mid-phase the
worker reconnects after the release window. Relay playback restarts at the drill
tag. WebRTC playback also resumes with a full tag and aligns with the other rooms.
Activity records the phase as one run with its cycle and reconnect counts. A spoken (TTS)
announcement cannot enter a talkback stream, so that combination still uses
separate deliveries with the release gap between them.

Three rules are structural, not settings:

1. **The spoken "This is a drill" announcement brackets every sound** — once
   before it and once after it, including every repetition inside a sounding
   phase — so no drill sound is ever heard without the tag on both sides,
   however someone happens to catch it. It cannot be removed from a sequence,
   and **if it does not play the drill is abandoned** rather than sounding an
   untagged emergency tone.

   Admins choose which sound this is (Drills → *Change*): either an existing
   sound, or an **uploaded recording** made on the spot. A recording is usually
   the better choice — a real, consistent voice instead of Protect's synthetic
   one, and because the file's length is measured on upload the console knows
   exactly how long the announcement takes rather than estimating it from text.
   Whatever is selected cannot be deleted from Sounds, and a drill refuses to
   start if it has been turned off. With nothing configured it falls back to
   the seeded spoken *"This is a drill."*
2. **A real emergency alert aborts a running drill immediately**, and the
   remaining steps are discarded. A drill's "all clear" landing four minutes
   into a real lockdown is the worst thing this system could do.
3. **A step that comes due late is never fired.** If the worker restarted
   across a pause, the drill aborts and says so in Activity, instead of playing
   a lockdown tone twenty minutes after it was meant to.

Drill steps are recorded as source `DRILL` — above scheduled bells (which stand
down during a drill) and below emergencies. Drills run on demand only; they are
never scheduled unattended.

> **Tell the console how long a Protect sound is.** Uploaded recordings carry
> their real duration and spoken messages are estimated from the text, but
> Protect never reports the length of its own sounds — so a webhook cue has a
> **How long is it?** field (Sounds → edit → seconds). Left blank it assumes 6
> seconds, and a longer message can be talked over by whatever comes next.
> Time it once and enter the number. As a safety net, a drill announcement that
> Protect refuses with a 5xx (device still sounding) is retried for up to 20s
> rather than abandoning the drill — a 5xx means nothing played, so retrying
> cannot double up.

**Only one thing plays at a time, and emergencies win.** Speakers drop
overlapping talkback and return HTTP 500 for TTS during playback, so every
delivery claims a DB-backed speaker lock for its estimated duration (real file
length when known). Priority is explicit:

| | Behaviour |
|---|---|
| Emergency | Seizes the speaker immediately — never queues, never fails with "busy". If the device itself is still sounding (5xx), it retries for ~9s until it gets through. A 5xx means nothing played, so retrying cannot double up. |
| Drill step | Waits up to 15s, like a bell. Never preempts — practice must not shove a real alert off the speaker. Aborted outright when a real alert starts. |
| Scheduled bell | Waits up to 15s for the speaker. **Stood down entirely while an alert or a drill is running** — a class bell mid-lockdown reads as "all clear". Recorded as skipped, with the reason. |
| Manual / announcement | Waits 4s, then reports "speaker busy". **Refused outright while an alert or drill is running**, with a message naming it. |

When WebRTC recordings are enabled, the web process offers each manual
recording to the worker through SQLite. An independent 50 ms poll handles
these offers and new repeating alerts even during scheduled playback. If
unclaimed after 600 ms, the web process can claim the recording itself.
Only one process wins. A worker that already accepted the recording is
never bypassed with a duplicate send. Playback in a separate process cannot
reuse the worker’s channels.

A new repeating alert replaces the previous one. An emergency **Play once**
temporarily interrupts streamed audio. An existing repeat resumes from its
beginning if it is still active, with its original expiry. Stopping or replacing
that repeat during the interruption takes priority. An interrupted drill or
ordinary recording does not resume.

## Setup

```
npm install
cp .env.example .env    # fill in — see phase0/README.md for how to get each value
npm run dev             # web on :3000 + worker, together
```

First visit creates the initial administrator account. `npm run create-admin --
<user> <pass>` recovers a lockout.

Key facts the .env comments don't cover:

- The **API key must be created on the console's own Protect → Integrations
  page**. Site Manager keys only work via the cloud connector (the app falls
  back automatically but warns — that path dies with the WAN). Protect-local
  keys default to ~30-day expiry: record the date in Settings so the console
  warns before it lapses.
- `PROTECT_USERNAME/PASSWORD` is a dedicated **local** console admin (not
  Ubiquiti SSO) — it powers TTS.
- Timezone defaults to America/Chicago (`SCHOOL_TZ` to override). All bell
  times are school-local; the materializer converts per-date (DST-safe,
  pinned by tests).

## Operating notes

- **Speakers can't overlap playback**: Protect returns HTTP 500 for TTS while
  a speaker is still playing (verified on 7.1.87). Space announcements a few
  seconds after bells. Failed/uncertain runs get a Re-trigger button in
  Activity.
- **Spoken messages are capped at 120 characters** — Protect's own TTS schema
  rejects longer text (observed on 7.1.87). The console enforces this while
  typing and when saving spoken cues. Anything longer should be a recording,
  which has no length limit.
- **No blind retries**: webhook POSTs aren't idempotent. The executor retries
  only provably-unsent requests; anything ambiguous becomes
  DELIVERY_UNCERTAIN for a human to re-trigger — a bell that might double is
  worse than a bell that asks.
- **Missed-bell policy**: if the worker was down past the grace window
  (default 2 min), the bell is recorded MISSED and never plays late.
- **Pause** skips scheduled bells (recorded as SKIPPED_PAUSED); manual and
  emergency playback ignore it.
- Backups are independent of the worker: a persistent systemd timer creates
  one validated `VACUUM INTO backups/daily/` snapshot per school date (14
  dates retained), while another creates a fresh database + `data/audio/`
  bundle in private R2. Settings creates unpruned local manual snapshots.
- A restore requires **both** `bell.db` (catalogue, schedules, users, audit)
  and `data/audio/` (the recording bytes). See `deploy/RUNBOOK.md`; never copy
  the live WAL database directly.

## Tests & verification

```
npm test                        # 420 unit tests: DST materialization, exactly-once
                                # claims, no-double-bell executor, speaker lock,
                                # repeating alerts, drill sequences, TTS voices, auth,
                                # bells from the speakers' own storage
npx tsx scripts/e2e-verify.ts   # webhook + TTS against the real console — AUDIBLE
npx tsx scripts/m7-verify.ts <file.mp3>   # upload → stream → lock → cue — AUDIBLE
npx tsx scripts/mic-verify.ts <rec.webm>  # browser-recording pipeline — AUDIBLE
npx tsx scripts/alert-verify.ts           # repeating emergency alert — AUDIBLE
npx tsx scripts/priority-verify.ts        # emergency preemption — AUDIBLE
npx tsx scripts/drill-verify.ts           # drill sequence: repeats, the tag on
                                          # both sides of each sound, and a real
                                          # alert aborting it — AUDIBLE, needs
                                          # the worker
npx tsx scripts/fob-verify.ts [--live]    # keychain-remote alarm provisioning
                                          # round-trip; --live waits for a real
                                          # button press (needs the web server)
```

Deployment configs for both processes are in `../deploy/` (launchd for a Mac,
systemd for the school mini PC). Production: `npm run build`, then
`start:web` + `start:worker` under supervision; reboot must bring both back.
The build is a deploy step, not a boot step — supervision restarts these
processes on failure, so building at start would make a crash loop into a
rebuild loop on a box that is also counting down to the next bell.
