/**
 * Rehearsal room schedule: Apps Script web app on top of one Google Calendar.
 * See IMPLEMENTATION_PLAN.md in the repository.
 *
 * Script Properties:
 *   CALENDAR_ID  ID of the "Rehearsal room" calendar (created by setup())
 *   ADMIN_TOKEN  token of the owner's edit-everything link (created by setup())
 *   BAND_LIST    JSON [{id, name, color, token}]; the admin manages bands from the page
 *                ("Группы" dialog). The token is the secret in the band's link.
 */

const CALENDAR_NAME = 'Rehearsal room';
const PAGE_URL = 'https://zvorykin.github.io/rehearsal-schedule/';
const UNTAGGED_COLOR = '#455a64';

/** Run once from the editor. Safe to run again: it only fills in what is missing, and prints every link. */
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

  Logger.log('Calendar: %s', props.getProperty('CALENDAR_ID'));
  Logger.log('Links (secret, one per band):');
  Logger.log('  Admin: %s?band=%s', PAGE_URL, props.getProperty('ADMIN_TOKEN'));
  getBands().forEach(band => Logger.log('  %s: %s?band=%s', band.name, PAGE_URL, band.token));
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
  whoami, listSlots, createSlot, moveSlot, deleteSlot,
  listBands, addBand, updateBand, deleteBand,
};

const MAX_SLOT_HOURS = 12;
const MAX_REPEAT_DAYS = 366;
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

/** Who the link belongs to, and the band list for the legend. Never returns tokens. */
function whoami({ token }) {
  const caller = resolveCaller(token);
  const bands = getBands();
  let me = null;
  if (caller && caller.admin) me = { admin: true, name: 'Администратор' };
  else if (caller) me = { bandId: caller.bandId, name: bands.find(b => b.id === caller.bandId).name };
  return { me, bands: bands.map(({ id, name, color }) => ({ id, name, color })) };
}

/*
 * Band management, admin only ("Группы" dialog). Each call returns the admin view:
 * the view-only link and every band with its secret link.
 * Deleting a band keeps its bookings in the calendar: they show grey and only the admin can edit them.
 */
function listBands({ token }) {
  requireAdmin(token);
  return adminView(getBands());
}

function addBand({ token, name, color }) {
  requireAdmin(token);
  return changeBands(bands => {
    const cleanName = checkBand(bands, null, name, color);
    bands.push({ id: Utilities.getUuid().slice(0, 8), name: cleanName, color, token: Utilities.getUuid() });
  });
}

/** Renames and recolors a band; its link stays the same. */
function updateBand({ token, bandId, name, color }) {
  requireAdmin(token);
  return changeBands(bands => {
    const band = findBand(bands, bandId);
    band.name = checkBand(bands, bandId, name, color);
    band.color = color;
  });
}

function deleteBand({ token, bandId }) {
  requireAdmin(token);
  return changeBands(bands => {
    bands.splice(bands.indexOf(findBand(bands, bandId)), 1);
  });
}

function adminView(bands) {
  return {
    viewUrl: PAGE_URL,
    bands: bands.map(band => ({
      id: band.id,
      name: band.name,
      color: band.color,
      url: PAGE_URL + '?band=' + encodeURIComponent(band.token),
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
 * Editable occurrences of a weekly series carry `seriesId` and the series end (`until`).
 */
function listSlots({ token, from, to }) {
  const caller = resolveCaller(token);
  const bands = getBands();
  const untilBySeries = {};
  return listEvents(parseTime(from), parseTime(to)).map(event => {
    const slot = toSlot(event, caller, bands);
    if (event.recurringEventId && slot.editable) {
      if (!(event.recurringEventId in untilBySeries)) {
        untilBySeries[event.recurringEventId] = untilOf(Calendar.Events.get(getCalendarId(), event.recurringEventId));
      }
      slot.seriesId = event.recurringEventId;
      slot.until = untilBySeries[event.recurringEventId];
    }
    return slot;
  });
}

/**
 * Books [start, end) for the caller's band; an admin passes `bandId`.
 * With `until` (RFC 3339), the slot repeats weekly up to and including that time.
 */
function createSlot({ token, start, end, bandId, until }) {
  const caller = requireCaller(token);
  const band = getBands().find(b => b.id === (caller.admin ? bandId : caller.bandId));
  if (!band) throw new Error('Выберите группу.');
  const range = parseRange(start, end, caller);

  // Overlaps between bands are allowed (changeovers, shared sessions), so no free-time check.
  const event = Calendar.Events.insert(Object.assign({
    summary: band.name,
    extendedProperties: { private: { band: band.id } },
  }, times(range), until ? { recurrence: [weeklyRule(range, until)] } : {}), getCalendarId());
  return toSlot(event, caller, getBands());
}

/**
 * Changes the time of one event. For an occurrence of a weekly series, `scope` is
 * "this" (only this occurrence) or "following" (this and later occurrences: the series
 * ends before this occurrence and a new weekly series starts at the new time, until `until`).
 */
function moveSlot({ token, eventId, start, end, scope, until }) {
  const caller = requireCaller(token);
  const event = getEditableEvent(caller, eventId);
  const range = parseRange(start, end, caller);

  if (scope === 'following') {
    const series = getSeries(event);
    // Create the new series first: if ending the old one fails, a duplicate is visible, nothing is lost.
    const created = Calendar.Events.insert(Object.assign({
      summary: series.summary,
      extendedProperties: series.extendedProperties,
      recurrence: [weeklyRule(range, until)],
    }, times(range)), getCalendarId());
    endSeriesBefore(series, event);
    return toSlot(created, caller, getBands());
  }
  const patched = Calendar.Events.patch(times(range), getCalendarId(), event.id);
  return toSlot(patched, caller, getBands());
}

/** Deletes one event; for a series occurrence with scope "following", also every later one. */
function deleteSlot({ token, eventId, scope }) {
  const caller = requireCaller(token);
  const event = getEditableEvent(caller, eventId);
  if (scope === 'following') endSeriesBefore(getSeries(event), event);
  else Calendar.Events.remove(getCalendarId(), event.id);
  return { id: event.id };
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
  if (last - range.start > MAX_REPEAT_DAYS * 24 * 3600000) {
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

function getSeries(occurrence) {
  if (!occurrence.recurringEventId) throw new Error('Эта бронь не повторяется.');
  return Calendar.Events.get(getCalendarId(), occurrence.recurringEventId);
}

/** Makes `series` stop before `occurrence`; removes it if that leaves no occurrences. */
function endSeriesBefore(series, occurrence) {
  const cut = new Date(occurrence.originalStartTime.dateTime);
  if (cut <= new Date(series.start.dateTime)) {
    Calendar.Events.remove(getCalendarId(), series.id);
    return;
  }
  const until = 'UNTIL=' + utcStamp(new Date(cut.getTime() - 1000));
  const recurrence = series.recurrence.map(line => {
    if (!line.startsWith('RRULE:')) return line;
    const parts = line.slice('RRULE:'.length).split(';').filter(part => !/^(UNTIL|COUNT)=/.test(part));
    return 'RRULE:' + parts.concat(until).join(';');
  });
  Calendar.Events.patch({ recurrence }, getCalendarId(), series.id);
}

function toSlot(event, caller, bands) {
  const bandId = bandOf(event);
  const band = bands.find(b => b.id === bandId);
  const allDay = !event.start.dateTime;
  return {
    id: event.id,
    title: band ? band.name : event.summary || 'Занято',
    start: event.start.dateTime || event.start.date,
    end: event.end.dateTime || event.end.date,
    allDay,
    color: band ? band.color : UNTAGGED_COLOR,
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

function getEditableEvent(caller, eventId) {
  if (typeof eventId !== 'string' || !eventId) throw new Error('Не указана бронь.');
  const event = Calendar.Events.get(getCalendarId(), eventId);
  if (event.status === 'cancelled') throw new Error('Этой брони больше нет. Обновите страницу.');
  if (!event.start.dateTime) throw new Error('События на весь день меняются только в Google Календаре.');
  if (!canEdit(caller, bandOf(event))) throw new Error('Можно менять только брони своей группы.');
  return event;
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

function bandOf(event) {
  const props = event.extendedProperties && event.extendedProperties.private;
  return props ? props.band : undefined;
}

function getBands() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty('BAND_LIST') || '[]');
}

function getCalendarId() {
  const id = PropertiesService.getScriptProperties().getProperty('CALENDAR_ID');
  if (!id) throw new Error('Не настроено: запустите setup() в редакторе Apps Script.');
  return id;
}
