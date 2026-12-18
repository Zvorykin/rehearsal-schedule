/**
 * Rehearsal room schedule: Apps Script web app on top of one Google Calendar.
 * See IMPLEMENTATION_PLAN.md in the repository.
 *
 * Script Properties (created by setup()):
 *   CALENDAR_ID  ID of the "Rehearsal room" calendar
 *   BANDS        JSON [{id, name, color, token}]
 *   ADMIN_TOKEN  token of the owner's edit-everything link
 */

const CALENDAR_NAME = 'Rehearsal room';

// Placeholders until the real band list is known; edit BANDS in Script Properties afterwards.
const DEFAULT_BANDS = [
  { id: 'band-a', name: 'Band A', color: '#1e88e5' },
  { id: 'band-b', name: 'Band B', color: '#e53935' },
  { id: 'band-c', name: 'Band C', color: '#43a047' },
  { id: 'band-d', name: 'Band D', color: '#fb8c00' },
  { id: 'band-e', name: 'Band E', color: '#8e24aa' },
];

/** Run once from the editor. Safe to run again: it only fills in what is missing. */
function setup() {
  const props = PropertiesService.getScriptProperties();

  if (!props.getProperty('CALENDAR_ID')) {
    const calendar = Calendar.Calendars.insert({
      summary: CALENDAR_NAME,
      timeZone: Session.getScriptTimeZone(),
    });
    props.setProperty('CALENDAR_ID', calendar.id);
  }
  if (!props.getProperty('BANDS')) {
    const bands = DEFAULT_BANDS.map(band => Object.assign({ token: Utilities.getUuid() }, band));
    props.setProperty('BANDS', JSON.stringify(bands));
  }
  if (!props.getProperty('ADMIN_TOKEN')) {
    props.setProperty('ADMIN_TOKEN', Utilities.getUuid());
  }

  Logger.log('Calendar: %s', props.getProperty('CALENDAR_ID'));
  Logger.log('Links: append these to the schedule page URL (GitHub Pages).');
  Logger.log('  admin: ?band=%s', props.getProperty('ADMIN_TOKEN'));
  getBands().forEach(band => Logger.log('  %s: ?band=%s', band.name, band.token));
}

/**
 * JSON API for the page (docs/index.html, served by GitHub Pages). The page is not served
 * by Apps Script: Google redirects script.google.com pages to /u/N/ and refuses to open them
 * when the browser is signed in to several Google accounts. A cross-origin fetch carries no
 * Google cookies, so it always runs as the owner.
 * Request body: {"action": "<name>", ...arguments}. Response: {"ok": true, "data": ...}
 * or {"ok": false, "error": "<message>"}.
 */
const API = { whoami, listSlots, createSlot, moveSlot, deleteSlot };

const MAX_SLOT_HOURS = 12;

function doPost(e) {
  let response;
  try {
    const request = JSON.parse(e.postData.contents);
    if (!Object.prototype.hasOwnProperty.call(API, request.action)) {
      throw new Error('Unknown action: ' + request.action);
    }
    response = { ok: true, data: API[request.action](request) };
  } catch (err) {
    response = { ok: false, error: err.message };
  }
  return ContentService.createTextOutput(JSON.stringify(response))
    .setMimeType(ContentService.MimeType.JSON);
}

/** Who the link belongs to, and the band list for the legend. Never returns tokens. */
function whoami({ token }) {
  const caller = resolveCaller(token);
  const bands = getBands();
  let me = null;
  if (caller && caller.admin) me = { admin: true, name: 'Admin' };
  else if (caller) me = { bandId: caller.bandId, name: bands.find(b => b.id === caller.bandId).name };
  return { me, bands: bands.map(({ id, name, color }) => ({ id, name, color })) };
}

/** Occurrences between `from` and `to` (RFC 3339), recurring series expanded. */
function listSlots({ token, from, to }) {
  const caller = resolveCaller(token);
  const bands = getBands();
  return listEvents(parseTime(from), parseTime(to)).map(event => toSlot(event, caller, bands));
}

/** Books [start, end) for the caller's band; an admin passes `bandId`. */
function createSlot({ token, start, end, bandId }) {
  const caller = requireCaller(token);
  const band = getBands().find(b => b.id === (caller.admin ? bandId : caller.bandId));
  if (!band) throw new Error('Choose a band.');
  const range = parseRange(start, end, caller);

  return withLock(() => {
    assertFree(range, null);
    const event = Calendar.Events.insert({
      summary: band.name,
      start: { dateTime: range.start.toISOString(), timeZone: Session.getScriptTimeZone() },
      end: { dateTime: range.end.toISOString(), timeZone: Session.getScriptTimeZone() },
      extendedProperties: { private: { band: band.id } },
    }, getCalendarId());
    return toSlot(event, caller, getBands());
  });
}

/** Moves or resizes one event (one occurrence, if it belongs to a series). */
function moveSlot({ token, eventId, start, end }) {
  const caller = requireCaller(token);
  const event = getEditableEvent(caller, eventId);
  const range = parseRange(start, end, caller);

  return withLock(() => {
    assertFree(range, event.id);
    const patched = Calendar.Events.patch({
      start: { dateTime: range.start.toISOString(), timeZone: Session.getScriptTimeZone() },
      end: { dateTime: range.end.toISOString(), timeZone: Session.getScriptTimeZone() },
    }, getCalendarId(), event.id);
    return toSlot(patched, caller, getBands());
  });
}

/** Deletes one event (one occurrence, if it belongs to a series). */
function deleteSlot({ token, eventId }) {
  const caller = requireCaller(token);
  const event = getEditableEvent(caller, eventId);
  Calendar.Events.remove(getCalendarId(), event.id);
  return { id: event.id };
}

function toSlot(event, caller, bands) {
  const bandId = bandOf(event);
  const band = bands.find(b => b.id === bandId);
  const allDay = !event.start.dateTime;
  return {
    id: event.id,
    title: band ? band.name : event.summary || 'Busy',
    start: event.start.dateTime || event.start.date,
    end: event.end.dateTime || event.end.date,
    allDay,
    color: band ? band.color : '#9e9e9e',
    // All-day events (e.g. "room closed") are edited in Google Calendar only.
    editable: !allDay && canEdit(caller, bandId),
  };
}

function listEvents(from, to) {
  const events = [];
  let pageToken;
  do {
    const page = Calendar.Events.list(getCalendarId(), {
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 250,
      pageToken: pageToken,
    });
    events.push(...(page.items || []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return events;
}

/** Throws if any event other than `exceptId` intersects the range. Touching ends are fine. */
function assertFree(range, exceptId) {
  const clash = listEvents(range.start, range.end).find(event => event.id !== exceptId);
  if (!clash) return;
  const bands = getBands();
  const band = bands.find(b => b.id === bandOf(clash));
  const who = band ? band.name : clash.summary || 'another booking';
  if (!clash.start.dateTime) throw new Error('The room is booked all day: ' + who + '.');
  const tz = Session.getScriptTimeZone();
  const from = Utilities.formatDate(new Date(clash.start.dateTime), tz, 'EEE d MMM HH:mm');
  const to = Utilities.formatDate(new Date(clash.end.dateTime), tz, 'HH:mm');
  throw new Error('Overlaps with ' + who + ', ' + from + '–' + to + '.');
}

function getEditableEvent(caller, eventId) {
  if (typeof eventId !== 'string' || !eventId) throw new Error('Missing event.');
  const event = Calendar.Events.get(getCalendarId(), eventId);
  if (event.status === 'cancelled') throw new Error('This slot no longer exists. Reload the page.');
  if (!event.start.dateTime) throw new Error('All-day events can be changed only in Google Calendar.');
  if (!canEdit(caller, bandOf(event))) throw new Error('You can change only your own band\'s slots.');
  return event;
}

function parseTime(value) {
  const date = new Date(value);
  if (typeof value !== 'string' || isNaN(date.getTime())) throw new Error('Invalid time: ' + value);
  return date;
}

function parseRange(start, end, caller) {
  const range = { start: parseTime(start), end: parseTime(end) };
  const hours = (range.end - range.start) / 3600000;
  if (hours <= 0) throw new Error('The slot must end after it starts.');
  if (hours > MAX_SLOT_HOURS) throw new Error('A slot can be at most ' + MAX_SLOT_HOURS + ' hours long.');
  if (!caller.admin && range.end <= new Date()) throw new Error('This time is already in the past.');
  return range;
}

/** Overlap check and write must run as one step, or two bands can book the same time. */
function withLock(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('The schedule is busy. Try again.');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function requireCaller(token) {
  const caller = resolveCaller(token);
  if (!caller) throw new Error('This link can only view the schedule.');
  return caller;
}

/** {admin: true}, {bandId}, or null for a missing or unknown token (read-only). */
function resolveCaller(token) {
  if (!token) return null;
  if (token === PropertiesService.getScriptProperties().getProperty('ADMIN_TOKEN')) {
    return { admin: true };
  }
  const band = getBands().find(b => b.token === token);
  return band ? { bandId: band.id } : null;
}

function canEdit(caller, bandId) {
  return !!caller && (caller.admin === true || (!!bandId && caller.bandId === bandId));
}

function bandOf(event) {
  const props = event.extendedProperties && event.extendedProperties.private;
  return props ? props.band : undefined;
}

function getBands() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty('BANDS') || '[]');
}

function getCalendarId() {
  const id = PropertiesService.getScriptProperties().getProperty('CALENDAR_ID');
  if (!id) throw new Error('Not set up: run setup() in the Apps Script editor.');
  return id;
}
