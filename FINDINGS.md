# Rehearsal room schedule: findings

Research notes, 2026-12-17.

## Problem

Several bands (about 5) share one rented rehearsal room. The set of bands is small and rarely changes. Most bands rehearse 1–2 times a week on fixed days at fixed times.

Requirements:

- A shared view of when the room is occupied.
- Easy editing: move a slot to another time or day, fill the schedule a month ahead.
- Nice to have: each band can edit only its own slots.
- Nice to have: people get notified when another band changes something.

## Options compared

| Option | Recurring slots | Per-band edit rights | Overlap handling | Accounts needed | Cost | Verdict |
|---|---|---|---|---|---|---|
| Google Calendar | Native (RRULE) | Per calendar only, so one calendar per band | Shown, not blocked | Google account per editor | Free | Recommended default |
| Teamup Calendar | Native | Per sub-calendar, per shareable link | Shown | No (links) | Free plan limited, see below | Good fit if limits allow |
| Google Sheets | Manual copying | Protected ranges, clumsy with a day×hour grid | Only via conditional formatting | Google account | Free | Use only for rent/payment accounting |
| Notion database (calendar view) | No true recurrence; recurring templates create pages only when due | Page-level permissions via Person property (paid plans) | Not checked | Notion account per editor | Free / paid | Good for notes and payments, weak for schedule |
| Notion Calendar (ex-Cron) | — | — | — | — | Free | Only a client on top of Google Calendar; adds nothing for this use case |
| Custom web app | Whatever we build | Easy to build | Can block overlaps | Our choice | Hosting + maintenance | Only if custom rules are needed (overlap blocking, payment split, bot) |

## Google Calendar

### Option A: one shared calendar (simplest)

- One `Rehearsal room` calendar, everyone gets **Make changes to events**.
- Each band uses a title prefix (`[Band A]`) and its own event color. Event color is stored on the event, so everyone sees it.
- Pros: 2-step setup, everyone subscribes to one calendar, no risk of picking the wrong calendar, simple embed.
- Cons: anyone can move or delete any band's event; there is no change history showing who did what. Deleted events stay in **Bin** for 30 days and can be restored.
- Variant: only the admin can edit, everyone else is read-only, bands ask for changes in chat. Safe, but the admin becomes a bottleneck.

### Option B: one calendar per band (per-band edit rights)

Setup (web UI only, calendar.google.com; not possible in mobile apps):

1. Create a dedicated Google account for the room, so calendars don't depend on one person's personal account.
2. Other calendars → **+** → **Create new calendar** → `Room – Band A`. Repeat per band.
3. **Settings and sharing** → **Share with specific people or groups**:
   - band members: **Make changes to events**;
   - everyone else: **See all event details**;
   - never give **Make changes and manage sharing** to anyone but the owner account.
4. Optional: one Google Group per band (`room-band-a@googlegroups.com`); share the calendar with the group so membership changes happen in one place.
5. Members accept the email invitation; on phones, enable sync for the calendar.
6. Bands create recurring events, e.g. weekly on Tuesday 19:00–22:00. To move one date: drag it and choose **This event**.
7. Optional combined view: **Integrate calendar** → **Customize** → add all band calendars → week view → embed the iframe (e.g. on a Google Site). Anonymous viewers only see events if the calendars are public (**Make available to public**), which exposes band names and times to anyone with the link.

Pitfalls:

- New events default to the user's personal calendar. An event created there is invisible to others, and the slot looks free. Always check the calendar dropdown.
- Overlaps are not blocked; check week view before booking.

Recommendation: start with option A if the bands trust each other; switch to option B if events start getting moved by the wrong people. Switching is cheap: open an event, change its calendar dropdown, choose **All events** for a recurring series.

### Change notifications

- Off by default. Each person opts in per calendar: calendar menu → **Settings and sharing** → **Other notifications** → set **New events**, **Changed events**, **Cancelled events** to **Email**.
- Email only, no push. Each person's settings affect only their own emails; the owner cannot enable them for others. The owner gets an email when someone subscribes.
- Unconfirmed caveat (from a 2014 third-party page): change emails may only work for calendars the person cannot edit. If true, option B works well (each person is read-only on other bands' calendars), while option A may produce no notifications. Test with two accounts before relying on it.
- Alternatives: a group-chat rule ("moved or cancelled a slot? post it here"), or a Google Apps Script "calendar updated" trigger that posts to Telegram (needs incremental-sync diffing; a few dozen lines to maintain).

## Teamup Calendar

- One calendar with one sub-calendar per band; one shareable link per band. Per link, set **Selected calendars**: Modify on the band's own sub-calendar, Read-only on the others. No accounts needed; the link is the credential.
- Permission level **Modify-from-same-link** lets a link edit only events created through that link.
- Free plan (per pricing page, Dec 2026): **5 users, 5 sub-calendars**, no end date; free calendars are deleted after 2 years without access. A shareable link counts as one user and can be used by many people.
- With 5 bands the free plan is fully used. Unconfirmed:
  - whether the administrator counts toward the 5 users;
  - whether per-sub-calendar link permissions ("Advanced permissions") are included in Free.
  - Test: create a free calendar, add 5 sub-calendars and 5 links with **Selected calendars** permissions.
- Trade-offs: no room to grow (a 6th band means Plus: 12 users/12 sub-calendars, $14/month yearly or $16 monthly); a leaked link lets anyone edit that band's events (regenerate the link); changes are attributed to a link, not a person.

## Open-source / self-hosted alternatives

No open-source project replicates Teamup's account-less link model; all need self-hosting and user accounts.

- **LibreBooking** (fork of Booked Scheduler, PHP + MySQL, Docker image): closest fit. Room = resource, bands = groups, users edit only their own reservations, recurring reservations, **blocks overlaps**, quotas. Dated UI.
- **Nextcloud Calendar**: one calendar per band, shared read-write to the band group and read-only to others; public link and embed; optional room-resource backend with conflict checks. Heavy if used only for a calendar.
- **Radicale**: tiny CalDAV server, rights file with regex rules (see below). No calendar web UI; use Thunderbird, Apple Calendar, DAVx5.
- **Open Web Calendar**: view-only layer that merges several ICS feeds into one embeddable page. Pairs with Radicale, Nextcloud or Google calendars.
- Poor fits: Cal.com, Easy!Appointments (client appointment booking, not shared room schedules).

### Radicale access control sketch

Access is per collection (calendar), not per event, so use one calendar per band under a shared principal: `/room/band-a/`, `/room/band-b/`.

`/etc/radicale/config`:

```ini
[auth]
type = htpasswd
htpasswd_filename = /etc/radicale/users
htpasswd_encryption = bcrypt

[rights]
type = from_file
file = /etc/radicale/rights

[storage]
filesystem_folder = /var/lib/radicale/collections
hook = git add -A && (git diff --cached --quiet || git commit -m "Changes by %(user)s")
```

`/etc/radicale/rights` (first match wins; `R`/`W` = plain collections, `r`/`w` = calendars and events):

```ini
[admin]
user: admin
collection: .*
permissions: RrWw

[own-principal]
user: .+
collection: {user}
permissions: R

[room-list]
user: .+
collection: room
permissions: R

# usernames follow <band>.<name>, e.g. band-a.alice
[band-write]
user: ([^.]+)\..+
collection: room/{0}
permissions: rw

[room-read]
user: .+
collection: room/[^/]+
permissions: r
```

Create calendars as admin:

```bash
curl -u admin -X MKCOL      https://cal.example.org/room/
curl -u admin -X MKCALENDAR https://cal.example.org/room/band-a/
```

Gotchas: clients auto-discover only the user's own home, so shared calendars must be added by full URL (works in Thunderbird; DAVx5/iOS are weaker); `w` lets band members edit or delete any event in their band's calendar (the git hook makes it recoverable); no overlap checks. Verify rules by trying to write to another band's calendar and expecting `403 Forbidden`.

## Google Calendar as backend, custom frontend

Google Calendar stays the single source of truth; another app or page is the interface.

1. **Other calendar apps** (Apple Calendar, Thunderbird, Fantastical, Notion Calendar, Outlook, DAVx5): different UI only; Google's permissions and limits stay.
2. **Read-only web views**: Google embed iframe; Open Web Calendar (merges ICS feeds, filterable); FullCalendar with its Google Calendar plugin (needs public calendars and an API key).
3. **Ready-made services**:
   - **Cal.com** (open source, free tier) connected to the room calendar: one "Rehearsal 3h" event type, recurring bookings, slots busy in Google Calendar are hidden, so overlaps are blocked. Only the booker gets reschedule/cancel links, which gives "edit only your own". No shared week view, so pair it with the embed or Open Web Calendar.
   - **Google appointment schedules**: limited on personal accounts, no recurring bookings. Weak fit.
   - **Make / Zapier**: "event updated" trigger posts to Telegram or a group chat. Fixes the notification gap without code.
4. **Own frontend on the Google Calendar API**:
   - **Google Apps Script web app** (preferred, available to us): see below.
   - Self-hosted web app or Telegram bot using a service account or OAuth for the room account. Needs hosting and secret management.

### Google Apps Script web app

- Apps Script is free with any Gmail account (it is not the paid Google Workspace, formerly "Google Apps"). JavaScript runs on Google's servers; scripts live in Drive; `clasp` CLI allows local development, git and deploys.
- It is free because it is a feature that makes Google's own products more useful; costs are bounded by per-account quotas. Free-account quotas (approximate, see the [quotas page](https://developers.google.com/apps-script/guides/services/quotas)): 6 min per execution, about 5,000 calendar events created per day, about 20,000 `UrlFetchApp` calls per day, about 90 min of trigger runtime per day, about 500 KB of script properties. Expected load is a few dozen calls a day.
- Deployment: **Execute as: Me** (room account), **Who has access: Anyone**. Users need no calendar rights; the script makes every change.
- Identity: one secret link per band (`?band=<token>`), tokens stored in Script Properties and rotated if leaked. `Session.getActiveUser().getEmail()` is usually empty for consumer accounts when the script runs as its owner, so it cannot identify bands.
- With the script enforcing rules, one room calendar is enough; each event is tagged with its band, and the script lets a band change only its own events and rejects overlaps. Optional Telegram notification on every change.
- UI: FullCalendar week view, drag-and-drop, color per band. Everyone can still subscribe read-only in their own calendar app.
- Downsides: 0.5–2 s per server call; banner "This application was created by a Google Apps Script user" for non-owners; long `script.google.com/macros/s/<id>/exec` URL (embed in a Google Site or shorten); one-time "Google hasn't verified this app" warning for the owner during authorization; no SLA, tied to the room account.
- Size: about 150 lines of `Code.gs` and about 100 lines of `index.html`.

## Claude's Google Calendar connector

Available in Claude sessions for the connected Google account.

- Can: list calendars, read/search events, create events (including recurring via RRULE) on a chosen calendar with a color, move or edit a single occurrence or a whole series, delete events, check overlaps across band calendars, suggest free slots.
- Cannot: create calendars, change sharing, change notification settings, set up embedding.
- The connected account may be a work account. The room calendar should belong to a dedicated account and be shared with the connected account with **Make changes to events**.

## Recommendation

1. Start with Google Calendar, option A (one shared calendar), owned by a dedicated room account.
2. Move to option B (one calendar per band) if edits by the wrong people become a problem.
3. If per-band rights, overlap blocking or chat notifications are needed, build a Google Apps Script web app on top of the room calendar.
4. Consider Teamup if account-less access matters and the free-plan test passes.
5. Keep rent/payment accounting in a separate Google Sheet if needed.

## Sources

- [Teamup pricing](https://www.teamup.com/pricing/)
- [Teamup free plan](https://calendar.teamup.com/kb/teamup-free-trial/)
- [Teamup: users, groups and links](https://calendar.teamup.com/kb/how-to-share-your-teamup-calendar-users-groups-links/)
- [Teamup: access permissions](https://calendar.teamup.com/kb/share-calendars-access-permissions/)
- [Teamup: administrator access](https://calendar.teamup.com/kb/calendar-administrator-access-explained/)
- [Google: change Calendar notifications](https://support.google.com/calendar/answer/37242)
- [Workspace update: be informed when someone subscribes](https://workspaceupdates.googleblog.com/2021/03/be-informed-when-someone-subscribes-to.html)
- [NC State OIT: Google Calendar notifications](https://oit.ncsu.edu/2021/04/15/new-google-calendar-notifications/)
- [CalenGoo: change notifications (2014)](https://www.calengoo.com/docs/pageadvanced/pagechangenotifications/pagechangenotifications.html)
