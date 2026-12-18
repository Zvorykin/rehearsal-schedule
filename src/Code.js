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
const API = { listSlots };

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

/**
 * Occurrences between `from` and `to` (RFC 3339), recurring series expanded.
 * Never returns tokens.
 */
function listSlots({ token, from, to }) {
  const caller = resolveCaller(token);
  const bands = getBands();
  const events = [];
  let pageToken;
  do {
    const page = Calendar.Events.list(getCalendarId(), {
      timeMin: from,
      timeMax: to,
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 250,
      pageToken: pageToken,
    });
    events.push(...(page.items || []));
    pageToken = page.nextPageToken;
  } while (pageToken);

  return events.map(event => {
    const bandId = bandOf(event);
    const band = bands.find(b => b.id === bandId);
    return {
      id: event.id,
      title: band ? band.name : event.summary || 'Busy',
      start: event.start.dateTime || event.start.date,
      end: event.end.dateTime || event.end.date,
      allDay: !event.start.dateTime,
      color: band ? band.color : '#9e9e9e',
      editable: canEdit(caller, bandId),
    };
  });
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
