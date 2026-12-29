// In-memory stand-in for the Google services that src/Code.js uses. It copies the Calendar API
// behavior the script depends on: weekly series with changed and cancelled occurrences, paging
// (including empty pages that still have a next page), and moving events between calendars.
const crypto = require('node:crypto');

const DAY = 24 * 3600000;
const stamp = ms => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, '');
const parseStamp = s => Date.parse(s.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z'));
const startOf = event => Date.parse(event.start.dateTime || event.start.date);
const endOf = event => Date.parse(event.end.dateTime || event.end.date);
const copy = value => JSON.parse(JSON.stringify(value));

class FakeGoogle {
  constructor({ now }) {
    this.now = Date.parse(now);
    this.properties = {};
    this.calendars = new Map(); // id -> { summary, timeZone, acl, colors, events: Map }
    this.log = [];
    this.calls = []; // names of Calendar API calls, in order
    this.lockFree = true;
    this.pageSize = Infinity;
    this.leaveBehind = null; // calendar ID: moving a series out of it leaves one booking there
    this.failOn = null; // (name, args) => error message, to make a call fail
    this.nextId = 1;
  }

  calendar(id) {
    const calendar = this.calendars.get(id);
    if (!calendar) throw new Error('Not Found');
    return calendar;
  }

  /** Every occurrence start of a master event, as ms; cancelled and changed ones included. */
  starts(master) {
    const lines = master.recurrence;
    const rule = Object.fromEntries(lines.find(l => l.startsWith('RRULE:')).slice(6).split(';').map(p => p.split('=')));
    if (rule.FREQ !== 'WEEKLY') throw new Error('Fake supports only weekly rules');
    const excluded = new Set(lines.filter(l => l.startsWith('EXDATE:')).flatMap(l => l.slice(7).split(',')).map(parseStamp));
    const until = !rule.UNTIL ? Infinity : rule.UNTIL.includes('T') ? parseStamp(rule.UNTIL) : parseStamp(rule.UNTIL + 'T235959Z');
    const first = startOf(master);
    const result = [];
    for (let i = 0; i < Number(rule.COUNT || 600); i++) {
      const start = first + i * 7 * Number(rule.INTERVAL || 1) * DAY;
      if (start > until) break;
      if (!excluded.has(start)) result.push(start);
    }
    return result;
  }

  occurrence(master, start) {
    const { recurrence, exceptions, ...rest } = master;
    return {
      ...copy(rest),
      id: master.id + '_' + stamp(start),
      recurringEventId: master.id,
      originalStartTime: { dateTime: new Date(start).toISOString() },
      start: { dateTime: new Date(start).toISOString() },
      end: { dateTime: new Date(start + endOf(master) - startOf(master)).toISOString() },
      ...copy(exceptions[stamp(start)] || {}),
    };
  }

  occurrences(master) {
    return this.starts(master).map(start => this.occurrence(master, start));
  }

  /** The master event and, for an occurrence ID, the occurrence's stamp. */
  locate(calendarId, id) {
    const events = this.calendar(calendarId).events;
    if (events.has(id)) return { master: events.get(id) };
    const [, masterId, key] = id.match(/^(.+)_(\d{8}T\d{6}Z)$/) || [];
    const master = events.get(masterId);
    if (!master || !this.starts(master).includes(parseStamp(key))) throw new Error('Not Found');
    return { master, key };
  }

  page(items, { maxResults = 250, pageToken }) {
    // Google may return fewer items than there are, even none; only a missing nextPageToken ends the list.
    if (items.length && !pageToken) return { items: [], nextPageToken: '0' };
    const from = Number(pageToken || 0);
    const to = from + Math.min(maxResults, this.pageSize);
    return { items: copy(items.slice(from, to)), nextPageToken: to < items.length ? String(to) : undefined };
  }

  get Calendar() {
    const visible = m => m.status !== 'cancelled';
    const inRange = ({ timeMin, timeMax }) => event =>
      (!timeMin || endOf(event) > Date.parse(timeMin)) && (!timeMax || startOf(event) < Date.parse(timeMax));
    const api = {
      Calendars: {
        insert: ({ summary, timeZone }) => {
          const id = 'cal' + this.nextId++ + '@group.calendar.google.com';
          this.calendars.set(id, { summary, timeZone, acl: [], colors: null, events: new Map() });
          return { id };
        },
        patch: (resource, id) => Object.assign(this.calendar(id), resource),
        remove: id => { this.calendar(id); this.calendars.delete(id); },
      },
      CalendarList: { patch: (resource, id) => { this.calendar(id).colors = copy(resource); } },
      Acl: { insert: (rule, id) => { this.calendar(id).acl.push(copy(rule)); } },
      Events: {
        insert: (resource, calendarId) => {
          const event = { status: 'confirmed', ...copy(resource), id: 'event' + this.nextId++, exceptions: {} };
          this.calendar(calendarId).events.set(event.id, event);
          const { exceptions, ...result } = event;
          return copy(result);
        },
        get: (calendarId, id) => {
          const { master, key } = this.locate(calendarId, id);
          if (key) return this.occurrence(master, parseStamp(key));
          const { exceptions, ...result } = master;
          return copy(result);
        },
        list: (calendarId, params = {}) => {
          let masters = [...this.calendar(calendarId).events.values()].filter(visible);
          if (params.privateExtendedProperty) {
            const [name, value] = params.privateExtendedProperty.split('=');
            masters = masters.filter(m => ((m.extendedProperties || {}).private || {})[name] === value);
          }
          const items = masters.flatMap(master => {
            if (!master.recurrence) return [master];
            const all = this.occurrences(master);
            if (params.singleEvents) return all.filter(visible);
            // Like Google: cancelled occurrences are listed too when series are not expanded.
            const { exceptions, ...series } = master;
            return [...all.filter(o => exceptions[o.id.split('_')[1]]), series];
          });
          return this.page(items.filter(inRange(params)), params);
        },
        instances: (calendarId, id, params = {}) => {
          const items = this.occurrences(this.locate(calendarId, id).master);
          return this.page(items.filter(visible).filter(inRange(params)), params);
        },
        patch: (resource, calendarId, id) => {
          const { master, key } = this.locate(calendarId, id);
          if (key) master.exceptions[key] = { ...master.exceptions[key], ...copy(resource) };
          else Object.assign(master, copy(resource));
          return api.Events.get(calendarId, id);
        },
        remove: (calendarId, id) => {
          const { master, key } = this.locate(calendarId, id);
          if (key) master.exceptions[key] = { ...master.exceptions[key], status: 'cancelled' };
          else master.status = 'cancelled';
        },
        move: (fromId, id, toId) => {
          const { master, key } = this.locate(fromId, id);
          if (key) throw new Error('Cannot move an occurrence');
          this.calendar(fromId).events.delete(id);
          this.calendar(toId).events.set(id, master);
          if (this.leaveBehind === fromId) {
            const { recurrence, ...single } = copy(master);
            this.calendar(fromId).events.set('left' + id, { ...single, id: 'left' + id, exceptions: {} });
          }
        },
      },
    };
    for (const [group, methods] of Object.entries(api)) {
      for (const [name, method] of Object.entries(methods)) {
        methods[name] = (...args) => {
          const call = group + '.' + name;
          this.calls.push(call);
          const failure = this.failOn && this.failOn(call, args);
          if (failure) throw new Error(failure);
          return method(...args);
        };
      }
    }
    return api;
  }

  /** Globals for the script's context. */
  globals() {
    const google = this;
    const properties = {
      getProperty: name => (name in this.properties ? this.properties[name] : null),
      setProperty: (name, value) => { this.properties[name] = String(value); },
    };
    return {
      Calendar: this.Calendar,
      PropertiesService: { getScriptProperties: () => properties },
      Session: { getScriptTimeZone: () => 'Europe/Moscow' },
      LockService: { getScriptLock: () => ({ tryLock: () => this.lockFree, releaseLock: () => {} }) },
      Logger: { log: (format, ...args) => { this.log.push(args.reduce((text, arg) => text.replace('%s', arg), format)); } },
      ContentService: {
        MimeType: { JSON: 'application/json' },
        createTextOutput: text => ({ text, setMimeType(type) { this.type = type; return this; } }),
      },
      Utilities: {
        getUuid: () => crypto.randomUUID(),
        formatDate: date => stamp(date.getTime()), // the script formats only UTC stamps
      },
      Date: class extends Date {
        constructor(...args) {
          if (args.length) super(...args);
          else super(google.now);
        }
      },
    };
  }
}

module.exports = { FakeGoogle, DAY };
