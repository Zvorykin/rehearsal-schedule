# Rehearsal room schedule: implementation plan

Written 2026-12-18. Background and the options we rejected are in [FINDINGS.md](FINDINGS.md).

## Decision

- **Backend:** Google Calendar, owned by the **personal** Google account (not the work account): one calendar per band (`Репетиции: <band>`) plus the main `Rehearsal room` calendar for everything else. All calendars are public read-only (ACL `default` reader), so anyone can subscribe; only the page, with a band's secret link, changes bookings.
- **API:** a Google Apps Script web app owned by the same personal account. It enforces all rules: each band can create, move and delete only its own slots.
- **Frontend:** a static page (`docs/index.html`) on GitHub Pages, <https://zvorykin.github.io/rehearsal-schedule/>, repository `Zvorykin/rehearsal-schedule` (public). It shows the week view and calls the API.
- **Development:** code lives in this folder and is pushed to Apps Script with `clasp`. Claude edits and pushes; the owner authorizes and deploys in the browser where Google requires a human.

Trade-off of using the personal account instead of a dedicated room account: the calendar and the script are tied to that person. If they leave the room or lose the account, the schedule goes with it. Consumer accounts cannot transfer calendar ownership, so moving later means recreating the calendar and the script under the new owner. The script makes this cheap (no data except calendar events), so this is acceptable for now.

## Architecture

```
GitHub Pages (band's secret link)             Apps Script (runs as owner)            Google Calendar
docs/index.html + FullCalendar   --fetch POST /exec-->  Code.js  --Advanced Calendar service-->  "Rehearsal room"
```

- Deployment: **Execute as: Me**, **Who has access: Anyone**. Visitors need no Google account and no calendar rights. The script makes every change as the owner.
- Identity: one secret link per band, `https://zvorykin.github.io/rehearsal-schedule/#band=<token>`. The token is in the fragment, so browsers never send it to GitHub Pages or other sites. Old `?band=<token>` links still work; the page rewrites them to `#band=` in the address bar. A link without a valid token opens the view read-only. An admin token can edit every band's slots.
- Every write goes through the server, which checks the band token and ownership. Overlaps between bands are allowed (decided 2026-12-18): changeovers and shared sessions happen, so the page shows overlapping slots side by side. The browser is never trusted.

### Files

| File | Purpose |
|---|---|
| `appsscript.json` | Manifest: time zone, Advanced Calendar service, OAuth scopes, web app settings |
| `src/Code.js` | `doPost` JSON API, the rule checks, `setup()` |
| `docs/index.html` | Page on GitHub Pages: FullCalendar week view, band colors, create/move/delete dialogs |
| `.clasp.json` | Script ID for `clasp` (safe to commit) |
| `tests/` | `npm test`: `code.test.js` runs `src/Code.js` on in-memory Google services (`fake-google.js`); `page.spec.js` runs the page in Chromium against the same backend. Both report uncovered lines |

### Configuration (Script Properties, set by `setup()`)

- `CALENDAR_ID`: ID of the main `Rehearsal room` calendar (events without a band: room closed, bookings of deleted bands). `setup()` creates it if the property is empty.
- `BAND_LIST`: JSON `[{id, name, color, token, calendarId}]`. The admin manages bands from the page ("Группы" dialog): add, rename, recolor, delete, copy links. Renaming keeps the link. Adding a band creates its calendar; renaming or recoloring also renames the calendar and recolors it in the owner's calendar list. Deleting a band disables its link, moves its bookings to the main calendar (grey, admin-only) and deletes its calendar. Google Calendar event titles keep the name they were created with. (Until 2026-12-18 bands were in `bands.json`; migrated with their tokens.)
- `ADMIN_TOKEN`: random token for the owner's link.

Tokens are generated with `Utilities.getUuid()`. To replace a leaked band link, press "Новая ссылка" in the "Группы" dialog and send the band the new link. The admin token is replaced in Script Properties.

### Data model

- One calendar event (or recurring series) per slot.
- The band is the calendar the event is in. The summary is `<Band name>`; the page's color comes from `BAND_LIST`. The page's slot ID is `<calendar key>/<event id>`, where the key is the band ID or `main`.
- Until 2026-12-21 all bookings were in the main calendar, tagged with the private extended property `band=<id>`; `setup()` moves tagged events to their band's calendar (`events.move`, series with their changed occurrences).
- Calendar access goes through the Advanced Calendar service (Calendar API v3), not `CalendarApp`, because the API handles single occurrences of a recurring series correctly (`instances`, patch by instance ID) and supports extended properties.

### Server API (JSON over `fetch` POST to `/exec`, handled by `doPost`)

The page is not served by Apps Script. With several Google accounts signed in, Google redirects `script.google.com/macros/s/...` to `/macros/u/N/s/...` and shows "Unable to open the file"; `google.script.run` fails the same way (both confirmed 2026-12-18). A cross-origin `fetch` carries no Google cookies, so it always runs as the owner. The body is plain text (`{"action": ..., "token": ..., ...}`), which keeps the request free of a CORS preflight that Apps Script cannot answer.

| Function | Rule |
|---|---|
| `listSlots(token, from, to)` | Anyone. Returns expanded occurrences (`singleEvents=true`) with band, color and `editable` for the caller |
| `createSlot(token, {start, end, until?})` | Valid band token |
| `moveSlot(token, eventId, start, end, scope)` | Owner band or admin. `scope` is `this` (one occurrence) or `following` (this and later occurrences; needs `until`) |
| `deleteSlot(token, eventId, scope)` | Owner band or admin. Same `scope` |
| `seriesEnd(token, eventId)` | Owner band or admin. End date of the occurrence's series; the dialog asks for it when it opens |
| `resetBandLink(token, bandId)` | Admin. New token for a band; the old link stops working |

- Recurring slots: weekly only, with an end date at most 366 days ahead. To extend a series, open its latest occurrence, choose "This and following dates" and set a later end date.
- Errors return a plain message that the page shows to the user (for example "You can change only your own band's slots.").

## Status

- Apps Script project: `Rehearsal room 338` (an existing empty project in the personal account), script ID in `.clasp.json`. Sources are in `src/`.
- 2026-12-18: phases 1 and 2 code pushed (`setup()`, `doGet`, `listSlots`, read-only week view). `setup()` run, web app deployed. Page moved to GitHub Pages; Apps Script now serves only the API (`doGet` removed).
- 2026-12-18: phase 3 code deployed (`whoami`, `createSlot`, `moveSlot`, `deleteSlot`; ownership, overlap and time checks under a script lock). Rejection paths tested with curl; booking with real band links still to be tested in a browser.
- 2026-12-18: real bands in `bands.json` (Мечтатель, MyStory, Nimea). Default periods 11:00–14:00, 14:00–17:00, 17:00–20:00, 20:00–23:00: the week view shows one row per period, so a click books one period and drags move by whole periods. The server still accepts any times up to 12 hours. Deploy with `npm run deploy`.
- 2026-12-18: time zone `Europe/Moscow` confirmed. Overlap blocking removed. Clicking a period or a slot opens a dialog with date and exact start and end times (5-minute steps, 11:00–23:00); the dialog also deletes. Dragging moves a slot by whole periods; resizing is done in the dialog. Creating a slot with a real band link works (a Nimea booking exists).
- 2026-12-18: phase 4 code deployed. New slots can repeat weekly until a chosen date (default 12 weeks, at most 366 days). For an occurrence of a series, the dialog offers "Only this date" or "This and following dates": the latter ends the old series before that date (`UNTIL`) and starts a new series at the new time with its own end date, so past occurrences keep their history. Dragging moves only that occurrence. Still to be tested in a browser with a band link.
- 2026-12-18: Russian interface; "Добавить" all-day row with a "+" per day; admin "Ссылки" dialog with every band link and an add-band form. Bands moved from `bands.json` to the `BAND_LIST` script property so the admin can add them from the page; existing tokens kept. Week view headers show weekday and day only.
- 2026-12-18: page loads faster: the calendar renders at once, `whoami` and the first `listSlots` run in parallel, a spinner greys out the grid while loading, and in week view the previous and next weeks are prefetched (cached 2 minutes, cleared on own changes).
- 2026-12-18: added a 08:00–11:00 period before the others; the grid and the dialog's time inputs now run 08:00–23:00. The all-day row (a "+" per day, label removed later) books the first period (08:00–11:00).
- 2026-12-18: all-day row has no label and is lower; guitar emoji favicon.
- 2026-12-18: modern restyle (card calendar, light grid with striped periods, rounded bookings with a band-color strip, soft buttons, pill legend, blurred dialog backdrop) with a dark theme; the header button switches Авто/Светлая/Тёмная and is remembered in localStorage.
- 2026-12-18: narrow bookings (under 110px, e.g. side by side) show the band name first and the time below it, wrapped if needed.
- 2026-12-18: phones (up to 600px wide) get "День" and "3 дня" views (3 days by default) instead of the week, short period labels ("08–11"), and the toolbar title on its own line.
- 2026-12-21: one Google calendar per band, public read-only, so anyone can see a band's rehearsals in their own calendar app; a band link shows only its own calendar ("В Google Календарь" and "Копировать iCal" buttons next to the band name in the header); the admin gets every calendar's links in the Группы dialog. Calendar IDs are not sent to view-only links. The page still shows all calendars together; each load reads one more calendar per band (about 0.2–0.4 s each, sequential). Migrated (`setup()` run by the owner) and deployed as @12; public iCal feeds of all calendars answer 200. `listSlots` for 3 weeks with 5 calendars: 2.7–3.6 s.
- 2026-12-29: a horizontal swipe over the grid (finger or mouse drag) opens the next or previous period in every view. With a mouse, a drag that starts on an editable booking still moves the booking; with a finger, moving a booking needs a long press.
- 2026-12-29: deployed:
  - tests for the API and the page (`npm test`);
  - "Эту и следующие даты" keeps later occurrences that were deleted (`EXDATE`) or moved one by one; still to be checked against the real Google Calendar;
  - deleting a band stops if any booking could not be moved to the main calendar;
  - coming back to a tab older than 2 minutes reloads the schedule; load errors go away after the next good load; a Google error page gives a readable message;
  - "Новая ссылка" button per band;
  - one request loads the visible week and its neighbours; the last schedule is kept in `localStorage` and shown read-only until the server answers; `listSlots` no longer reads every series;
  - tokens moved to the URL fragment; `integrity` hashes on the FullCalendar scripts.
- 2026-12-29: the mouse wheel over the grid opens the next (down) or previous (up) period in every view, one period per turn of the wheel. If the page is taller than the window, it scrolls to its edge first.
- Web app deployment ID: `AKfycby6A8UswgYffttX6IdTQQJi0pwr4-mij2uvL64gE1zjPmeKgwe5objOLi2DxRqOtPLz`. Update it with `npx clasp push && npx clasp redeploy <id>` so the API URL in `docs/index.html` stays the same. The page updates on `git push` to `main`.

## Phases

Each phase ends with a deployed version that works.

1. **Skeleton.** `clasp create`, manifest, `setup()` creates the calendar and band config, `doPost` answers API calls. Owner runs `setup()` once in the editor to grant permissions.
   - Done when: the calendar exists in the owner's Google Calendar and the web app URL opens.
2. **Read-only view.** `listSlots`, FullCalendar week view with band colors, previous and next week navigation.
   - Done when: events added by hand in Google Calendar appear in the web app.
3. **Edit single slots.** Token links, `createSlot`, `moveSlot` (drag and drop), `deleteSlot`, ownership checks.
   - Done when: band A can create, move and delete its own slot; band A cannot move band B's slot.
4. **Recurring slots.** Weekly series with end date; move or delete "this occurrence" or "whole series".
   - Done when: a weekly series shows in Google Calendar as one series; moving one occurrence leaves the rest unchanged.
5. **Roll out.** Final deployment, one link per band, short instructions for the bands, optional read-only subscription to the calendar in their own calendar apps.
6. **Optional: notifications.** On every successful write, post a message to a Telegram group (bot token in Script Properties). Done in the server write path, so no calendar-diffing trigger is needed.

## Non-goals

User accounts, payments or rent split, a mobile app, approval workflows, change history beyond Google Calendar's own.

## Owner setup (one-time)

1. Sign in to the personal account in the browser.
2. Turn on the Apps Script API for that account: <https://script.google.com/home/usersettings> → **Google Apps Script API** → **On**. Without this, `clasp` fails with "User has not enabled the Apps Script API".
3. In this folder, run `npx clasp login` and choose the personal account in the browser window. `clasp` saves a refresh token in `~/.clasprc.json`. That file gives access to the account's Apps Script projects: never commit or share it. Run `npx clasp logout` to revoke it locally.
4. After Claude pushes phase 1: open the project in the Apps Script editor (`npx clasp open-script`), run `setup()` once, and accept the permission prompt. The "Google hasn't verified this app" warning is expected: choose **Advanced** → **Go to Rehearsal room (unsafe)**. This is your own script.
5. Deploy: **Deploy** → **New deployment** → **Web app**, Execute as **Me**, access **Anyone**. Later deployments can be done by Claude with `clasp`.

## Risks to verify early

- Moving one occurrence of a series through the Advanced Calendar service: confirm in phase 4 that it creates an exception and does not touch the rest of the series.
- Server latency (0.5–2 s per call): FullCalendar must show a pending state and roll back a drag if the server rejects it.
