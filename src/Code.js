/**
 * Rehearsal room schedule: Apps Script web app on top of Google Calendar.
 * Each band has its own calendar; the main calendar holds everything else (e.g. "room closed",
 * bookings of deleted bands). All calendars are public read-only, so anyone can subscribe to them;
 * changes go only through this script, which checks the band's secret link.
 * See IMPLEMENTATION_PLAN.md in the repository.
 *
 * Script Properties:
 *   CALENDAR_ID  ID of the main "Rehearsal room" calendar (created by setup())
 *   ADMIN_TOKEN  token of the owner's edit-everything link (created by setup())
 *   BAND_LIST    JSON [{id, name, color, token, calendarId}]; the admin manages bands from the page
 *                ("Группы" dialog). The token is the secret in the band's link.
 */

const CALENDAR_NAME = 'Rehearsal room';
const PAGE_URL = 'https://zvorykin.github.io/rehearsal-schedule/';
const UNTAGGED_COLOR = '#455a64';

/**
 * Run once from the editor. Safe to run again: it only fills in what is missing, and prints every link.
 * It also gives every band its own calendar and moves the band's bookings there from the main
 * calendar (bookings made before bands had calendars carry a private `band` property).
 */
function setup() {
  const props = PropertiesService.getScriptProperties();

  if (!props.getProperty('CALENDAR_ID')) {
    const calendar = Calendar.Calendars.insert({
      summary: CALENDAR_NAME,
      timeZone: Session.getScriptTimeZone(),
    });
    props.setProperty('CALENDAR_ID', calendar.id);
  }
  if (!props.getProperty('ADMIN_TOKEN')) {
    props.setProperty('ADMIN_TOKEN', Utilities.getUuid());
  }
  makePublic(getCalendarId());
  changeBands(bands => bands.forEach(band => {
    if (!band.calendarId) createBandCalendar(band);
    makePublic(band.calendarId);
    moveEvents(getCalendarId(), band.calendarId, { privateExtendedProperty: 'band=' + band.id });
  }));

  Logger.log('Main calendar: %s', props.getProperty('CALENDAR_ID'));
  Logger.log('Links (secret, one per band):');
  Logger.log('  Admin: %s', secretUrl(props.getProperty('ADMIN_TOKEN')));
  getBands().forEach(band => Logger.log('  %s: %s (calendar %s)', band.name, secretUrl(band.token), band.calendarId));
}

/** The token is in the fragment, which browsers never send to the page's server. */
function secretUrl(token) {
  return PAGE_URL + '#band=' + encodeURIComponent(token);
}

/**
 * JSON API for the page (docs/index.html, served by GitHub Pages). The page is not served
 * by Apps Script: Google redirects script.google.com pages to /u/N/ and refuses to open them
 * when the browser is signed in to several Google accounts. A cross-origin fetch carries no
 * Google cookies, so it always runs as the owner.
 * Request body: {"action": "<name>", ...arguments}. Response: {"ok": true, "data": ...}
 * or {"ok": false, "error": "<message>"}.
 */
const API = {
  whoami, listSlots, seriesEnd, createSlot, moveSlot, deleteSlot,
  listBands, addBand, updateBand, resetBandLink, deleteBand,
};

const MAX_SLOT_HOURS = 12;
const MAX_REPEAT_DAYS = 366;
const DAY_MS = 24 * 3600000;
const MAX_BAND_NAME = 40;

function doPost(e) {
  let response;
  try {
    const request = JSON.parse(e.postData.contents);
    if (!Object.prototype.hasOwnProperty.call(API, request.action)) {
      throw new Error('Неизвестное действие: ' + request.action);
    }
    response = { ok: true, data: API[request.action](request) };
  } catch (err) {
    response = { ok: false, error: err.message };
  }
  return ContentService.createTextOutput(JSON.stringify(response))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Who the link belongs to and the band list for the legend. Never returns tokens.
 * A band's link also gets its own calendar's ID; the admin gets every calendar from listBands.
 */
function whoami({ token }) {
  const caller = resolveCaller(token);
  const bands = getBands();
  let me = null;
  if (caller && caller.admin) me = { admin: true, name: 'Администратор' };
  else if (caller) {
    const band = bands.find(b => b.id === caller.bandId);
    me = { bandId: band.id, name: band.name, calendarId: band.calendarId };
  }
  return { me, bands: bands.map(({ id, name, color }) => ({ id, name, color })) };
}

/*
 * Band management, admin only ("Группы" dialog). Each call returns the admin view:
 * the view-only link and every band with its secret link.
 * Deleting a band moves its bookings to the main calendar, where they show grey and only the admin
 * can edit them, then deletes the band's calendar.
 */
function listBands({ token }) {
  requireAdmin(token);
  return adminView(getBands());
}

function addBand({ token, name, color }) {
  requireAdmin(token);
  return changeBands(bands => {
    const band = { id: Utilities.getUuid().slice(0, 8), name: checkBand(bands, null, name, color), color, token: Utilities.getUuid() };
    createBandCalendar(band);
    bands.push(band);
  });
}

/** Renames and recolors a band; its link stays the same. */
function updateBand({ token, bandId, name, color }) {
  requireAdmin(token);
  return changeBands(bands => {
    const band = findBand(bands, bandId);
    band.name = checkBand(bands, bandId, name, color);
    band.color = color;
    if (band.calendarId) {
      Calendar.Calendars.patch({ summary: bandCalendarName(band) }, band.calendarId);
      colorBandCalendar(band);
    }
  });
}

/** Gives a band a new secret link, e.g. when the old one leaked; the old link stops working. */
function resetBandLink({ token, bandId }) {
  requireAdmin(token);
  return changeBands(bands => { findBand(bands, bandId).token = Utilities.getUuid(); });
}

function deleteBand({ token, bandId }) {
  requireAdmin(token);
  return changeBands(bands => {
    const band = findBand(bands, bandId);
    if (band.calendarId) {
      moveEvents(band.calendarId, getCalendarId(), {});
      // Deleting a calendar deletes its events, so stop if anything was left behind. Cancelled
      // occurrences are listed too; they hold no booking.
      if (listAll(band.calendarId, {}).some(event => event.status !== 'cancelled')) {
        throw new Error('Не все брони удалось перенести, группа не удалена. Попробуйте ещё раз.');
      }
      Calendar.Calendars.remove(band.calendarId);
    }
    bands.splice(bands.indexOf(band), 1);
  });
}

function bandCalendarName(band) {
  return 'Репетиции: ' + band.name;
}

/** Creates the band's calendar and stores its ID in `band.calendarId`. */
function createBandCalendar(band) {
  band.calendarId = Calendar.Calendars.insert({
    summary: bandCalendarName(band),
    timeZone: Session.getScriptTimeZone(),
  }).id;
  makePublic(band.calendarId);
  colorBandCalendar(band);
}

/** Anyone may see the calendar's events (subscribe in Google Calendar or by iCal); only the owner may change it. */
function makePublic(calendarId) {
  Calendar.Acl.insert({ role: 'reader', scope: { type: 'default' } }, calendarId);
}

/** The band's color for the calendar in the owner's Google Calendar (members pick their own). */
function colorBandCalendar(band) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(band.color.slice(i, i + 2), 16));
  const foregroundColor = 0.299 * r + 0.587 * g + 0.114 * b > 160 ? '#000000' : '#ffffff';
  Calendar.CalendarList.patch({ backgroundColor: band.color, foregroundColor }, band.calendarId, { colorRgbFormat: true });
}

/**
 * Moves every event matching `filter` (past ones too) from one calendar to another.
 * Series and single events go first; a changed occurrence of a series normally travels with
 * its series, so a failed move of one is ignored.
 */
function moveEvents(fromId, toId, filter) {
  const events = listAll(fromId, filter);
  events.sort((a, b) => Number(!!a.recurringEventId) - Number(!!b.recurringEventId));
  events.forEach(event => {
    try {
      Calendar.Events.move(fromId, event.id, toId);
    } catch (err) {
      if (!event.recurringEventId) throw err;
    }
  });
}

function adminView(bands) {
  return {
    viewUrl: PAGE_URL,
    calendarId: getCalendarId(),
    bands: bands.map(band => ({
      id: band.id,
      name: band.name,
      color: band.color,
      calendarId: band.calendarId,
      url: secretUrl(band.token),
    })),
  };
}

/** Read-modify-write of the band list under a lock, so two admin tabs cannot overwrite each other. */
function changeBands(mutate) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('Сервер занят. Попробуйте ещё раз.');
  try {
    const bands = getBands();
    mutate(bands);
    PropertiesService.getScriptProperties().setProperty('BAND_LIST', JSON.stringify(bands));
    return adminView(bands);
  } finally {
    lock.releaseLock();
  }
}

function findBand(bands, bandId) {
  const band = bands.find(b => b.id === bandId);
  if (!band) throw new Error('Группа не найдена. Обновите страницу.');
  return band;
}

/** Validates a band's name and color; returns the trimmed name. */
function checkBand(bands, exceptId, name, color) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (!cleanName || cleanName.length > MAX_BAND_NAME) {
    throw new Error('Название группы: от 1 до ' + MAX_BAND_NAME + ' символов.');
  }
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw new Error('Неверный цвет.');
  if (bands.some(band => band.id !== exceptId && band.name.toLowerCase() === cleanName.toLowerCase())) {
    throw new Error('Группа «' + cleanName + '» уже есть.');
  }
  return cleanName;
}

/**
 * Occurrences between `from` and `to` (RFC 3339), recurring series expanded.
 * Editable occurrences of a weekly series carry `seriesId`; seriesEnd() tells when the series ends.
 */
function listSlots({ token, from, to }) {
  const caller = resolveCaller(token);
  const range = { timeMin: parseTime(from).toISOString(), timeMax: parseTime(to).toISOString(), singleEvents: true };
  return getCalendars().flatMap(cal => listAll(cal.id, range).map(event => {
    const slot = toSlot(event, caller, cal);
    if (event.recurringEventId && slot.editable) slot.seriesId = event.recurringEventId;
    return slot;
  }));
}

/** End of the series an occurrence belongs to. Separate from listSlots: it costs a call per series. */
function seriesEnd({ token, eventId }) {
  const { cal, event } = getEditableEvent(requireCaller(token), eventId);
  return { until: untilOf(getSeries(cal, event)) };
}

/**
 * Books [start, end) for the caller's band; an admin passes `bandId`.
 * With `until` (RFC 3339), the slot repeats weekly up to and including that time.
 */
function createSlot({ token, start, end, bandId, until }) {
  const caller = requireCaller(token);
  const cal = getCalendars().find(c => c.band && c.band.id === (caller.admin ? bandId : caller.bandId));
  if (!cal) throw new Error('Выберите группу.');
  const range = parseRange(start, end, caller);

  // Overlaps between bands are allowed (changeovers, shared sessions), so no free-time check.
  const event = Calendar.Events.insert(Object.assign(
    { summary: cal.band.name },
    times(range),
    until ? { recurrence: [weeklyRule(range, until)] } : {},
  ), cal.id);
  return toSlot(event, caller, cal);
}

/**
 * Changes the time of one event. For an occurrence of a weekly series, `scope` is
 * "this" (only this occurrence) or "following" (this and later occurrences: the series
 * ends before this occurrence and a new weekly series starts at the new time, until `until`).
 * Later occurrences that were deleted or moved one by one stay deleted or moved.
 */
function moveSlot({ token, eventId, start, end, scope, until }) {
  const caller = requireCaller(token);
  const { cal, event } = getEditableEvent(caller, eventId);
  const range = parseRange(start, end, caller);

  if (scope === 'following') {
    const series = getSeries(cal, event);
    const rule = weeklyRule(range, until);
    const { skipped, moved } = laterChanges(cal, series, event, range, parseTime(until));
    // Create the new series first: if ending the old one fails, a duplicate is visible, nothing is lost.
    const created = Calendar.Events.insert(Object.assign({
      summary: series.summary,
      recurrence: [rule].concat(skipped.length ? 'EXDATE:' + skipped.map(utcStamp).join(',') : []),
    }, times(range)), cal.id);
    if (moved.length) {
      const occurrences = occurrencesByStart(cal, created, parseTime(until));
      moved.forEach(({ week, start, end }) =>
        Calendar.Events.patch({ start, end }, cal.id, occurrences.get(week.getTime()).id));
    }
    endSeriesBefore(cal, series, event);
    return toSlot(created, caller, cal);
  }
  const patched = Calendar.Events.patch(times(range), cal.id, event.id);
  return toSlot(patched, caller, cal);
}

/**
 * One-off changes of a weekly series after `occurrence`, as weeks of the new series that replaces it
 * from `range.start` until `until`: `skipped` weeks, and `moved` ones with their own start and end.
 */
function laterChanges(cal, series, occurrence, range, until) {
  const week = 7 * DAY_MS;
  const first = Date.parse(occurrence.originalStartTime.dateTime);
  const shift = range.start - first;
  const length = Date.parse(series.end.dateTime) - Date.parse(series.start.dateTime);
  // An occurrence may have been moved past `until`, so look further.
  const occurrences = occurrencesByStart(cal, series, new Date(until.getTime() + MAX_REPEAT_DAYS * DAY_MS));
  const seriesEnd = untilOf(series);
  const last = Math.min(until - shift, seriesEnd ? Date.parse(seriesEnd) : Math.max(...occurrences.keys()));
  const skipped = [];
  const moved = [];
  for (let time = first + week; time <= last; time += week) {
    const event = occurrences.get(time);
    if (!event) {
      skipped.push(new Date(time + shift));
      continue;
    }
    const start = Date.parse(event.start.dateTime);
    if (start !== time || Date.parse(event.end.dateTime) - start !== length) {
      moved.push({ week: new Date(time + shift), start: event.start, end: event.end });
    }
  }
  return { skipped, moved };
}

/** Occurrences of a series that start before `before`: Map from the original start (ms) to the event. */
function occurrencesByStart(cal, series, before) {
  const events = allPages(page => Calendar.Events.instances(cal.id, series.id, Object.assign(page, { timeMax: before.toISOString() })));
  return new Map(events.map(event => [Date.parse(event.originalStartTime.dateTime), event]));
}

/** Deletes one event; for a series occurrence with scope "following", also every later one. */
function deleteSlot({ token, eventId, scope }) {
  const caller = requireCaller(token);
  const { cal, event } = getEditableEvent(caller, eventId);
  if (scope === 'following') endSeriesBefore(cal, getSeries(cal, event), event);
  else Calendar.Events.remove(cal.id, event.id);
  return { id: slotId(cal, event) };
}

function times(range) {
  const timeZone = Session.getScriptTimeZone();
  return {
    start: { dateTime: range.start.toISOString(), timeZone },
    end: { dateTime: range.end.toISOString(), timeZone },
  };
}

function weeklyRule(range, until) {
  const last = parseTime(until);
  if (last < range.start) throw new Error('Дата окончания повтора должна быть позже первой даты.');
  if (last - range.start > MAX_REPEAT_DAYS * DAY_MS) {
    throw new Error('Еженедельная бронь может повторяться не дольше ' + MAX_REPEAT_DAYS + ' дней.');
  }
  return 'RRULE:FREQ=WEEKLY;UNTIL=' + utcStamp(last);
}

function utcStamp(date) {
  return Utilities.formatDate(date, 'UTC', "yyyyMMdd'T'HHmmss'Z'");
}

/** End of a series as RFC 3339, or null if it repeats forever (e.g. created in Google Calendar). */
function untilOf(series) {
  const rule = (series.recurrence || []).find(line => line.startsWith('RRULE:')) || '';
  const match = rule.match(/UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?/);
  if (!match) return null;
  const [, y, mo, d, h = '23', mi = '59', sec = '59'] = match;
  return y + '-' + mo + '-' + d + 'T' + h + ':' + mi + ':' + sec + 'Z';
}

function getSeries(cal, occurrence) {
  if (!occurrence.recurringEventId) throw new Error('Эта бронь не повторяется.');
  return Calendar.Events.get(cal.id, occurrence.recurringEventId);
}

/** Makes `series` stop before `occurrence`; removes it if that leaves no occurrences. */
function endSeriesBefore(cal, series, occurrence) {
  const cut = new Date(occurrence.originalStartTime.dateTime);
  if (cut <= new Date(series.start.dateTime)) {
    Calendar.Events.remove(cal.id, series.id);
    return;
  }
  const until = 'UNTIL=' + utcStamp(new Date(cut.getTime() - 1000));
  const recurrence = series.recurrence.map(line => {
    if (!line.startsWith('RRULE:')) return line;
    const parts = line.slice('RRULE:'.length).split(';').filter(part => !/^(UNTIL|COUNT)=/.test(part));
    return 'RRULE:' + parts.concat(until).join(';');
  });
  Calendar.Events.patch({ recurrence }, cal.id, series.id);
}

/** The page's ID of an event: calendar key and event ID, unique across calendars. */
function slotId(cal, event) {
  return cal.key + '/' + event.id;
}

function toSlot(event, caller, cal) {
  const band = cal.band;
  const allDay = !event.start.dateTime;
  return {
    id: slotId(cal, event),
    title: band ? band.name : event.summary || 'Занято',
    start: event.start.dateTime || event.start.date,
    end: event.end.dateTime || event.end.date,
    allDay,
    color: band ? band.color : UNTAGGED_COLOR,
    // All-day events (e.g. "room closed") are edited in Google Calendar only.
    editable: !allDay && canEdit(caller, band && band.id),
  };
}

/** Every event of a calendar that matches `params`. */
function listAll(calendarId, params) {
  return allPages(page => Calendar.Events.list(calendarId, Object.assign(page, params)));
}

/** Events of every page. A page may be empty and still not be the last one. */
function allPages(fetchPage) {
  const events = [];
  let pageToken;
  do {
    const page = fetchPage({ maxResults: 2500, pageToken });
    events.push(...(page.items || []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return events;
}

/** Resolves a page slot ID to its calendar and event, and checks the caller may change it. */
function getEditableEvent(caller, id) {
  const match = typeof id === 'string' && id.match(/^([^/]+)\/(.+)$/);
  const cal = match && getCalendars().find(c => c.key === match[1]);
  if (!cal) throw new Error('Не указана бронь. Обновите страницу.');
  if (!canEdit(caller, cal.band && cal.band.id)) throw new Error('Можно менять только брони своей группы.');
  const event = Calendar.Events.get(cal.id, match[2]);
  if (event.status === 'cancelled') throw new Error('Этой брони больше нет. Обновите страницу.');
  if (!event.start.dateTime) throw new Error('События на весь день меняются только в Google Календаре.');
  return { cal, event };
}

function parseTime(value) {
  const date = new Date(value);
  if (typeof value !== 'string' || isNaN(date.getTime())) throw new Error('Неверное время: ' + value);
  return date;
}

function parseRange(start, end, caller) {
  const range = { start: parseTime(start), end: parseTime(end) };
  const hours = (range.end - range.start) / 3600000;
  if (hours <= 0) throw new Error('Бронь должна заканчиваться позже, чем начинается.');
  if (hours > MAX_SLOT_HOURS) throw new Error('Бронь может длиться не больше ' + MAX_SLOT_HOURS + ' часов.');
  if (!caller.admin && range.end <= new Date()) throw new Error('Это время уже прошло.');
  return range;
}

function requireAdmin(token) {
  const caller = requireCaller(token);
  if (!caller.admin) throw new Error('Это доступно только администратору.');
  return caller;
}

function requireCaller(token) {
  const caller = resolveCaller(token);
  if (!caller) throw new Error('По этой ссылке можно только смотреть расписание.');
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

function getBands() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty('BAND_LIST') || '[]');
}

/**
 * Calendars the page shows: the main one (key "main", no band) and one per band (key = band ID).
 * Bands without a calendar yet (before setup() runs) are left out.
 */
function getCalendars() {
  return [{ key: 'main', id: getCalendarId(), band: null }].concat(
    getBands().filter(band => band.calendarId).map(band => ({ key: band.id, id: band.calendarId, band })));
}

function getCalendarId() {
  const id = PropertiesService.getScriptProperties().getProperty('CALENDAR_ID');
  if (!id) throw new Error('Не настроено: запустите setup() в редакторе Apps Script.');
  return id;
}
