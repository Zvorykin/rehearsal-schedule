const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createBackend, createRoom } = require('./backend');

const at = (day, time) => new Date(`2026-12-${day}T${time}:00+03:00`).toISOString();
const DECEMBER = { from: '2026-12-01T00:00:00+03:00', to: '2027-01-01T00:00:00+03:00' };
const YEAR = { from: '2026-12-01T00:00:00+03:00', to: '2027-12-01T00:00:00+03:00' };
/** "MM-DD HH:mm" in Moscow, for short expectations. */
const local = iso => new Date(Date.parse(iso) + 3 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
const starts = (room, range = DECEMBER, args = {}) => room.api('listSlots', { ...range, ...args }).map(s => local(s.start)).sort();

/** Books a weekly series for Альфа: Thursdays 17:00–20:00 from December 17. */
function weekly(room, until = at(31, '23:59')) {
  return room.api('createSlot', { token: room.alpha.token, start: at(17, '17:00'), end: at(17, '20:00'), until });
}
const slotOn = (room, day, token = room.alpha.token, range = YEAR) =>
  room.api('listSlots', { token, ...range }).find(s => local(s.start).startsWith(day));

describe('setup', () => {
  test('creates the main calendar and the admin token once', () => {
    const { google, setup } = createBackend();
    setup();
    const before = { ...google.properties };
    setup();
    assert.deepEqual(google.properties, before);
    assert.equal(google.calendars.size, 1);
    const main = google.calendar(before.CALENDAR_ID);
    assert.equal(main.summary, 'Rehearsal room');
    assert.deepEqual(main.acl[0], { role: 'reader', scope: { type: 'default' } });
    assert.match(google.log.join('\n'), new RegExp('Admin: https://\\S+#band=' + before.ADMIN_TOKEN));
  });

  test('gives old bands a calendar and moves their tagged bookings there', () => {
    const { google, setup, api } = createBackend();
    setup();
    const mainId = google.properties.CALENDAR_ID;
    google.properties.BAND_LIST = JSON.stringify([{ id: 'old', name: 'Старая', color: '#000000', token: 't' }]);
    const event = { start: { dateTime: at(18, '11:00') }, end: { dateTime: at(18, '14:00') } };
    google.Calendar.Events.insert({ ...event, extendedProperties: { private: { band: 'old' } } }, mainId);
    google.Calendar.Events.insert({ ...event, summary: 'Уборка' }, mainId);
    assert.equal(api('listSlots', DECEMBER).length, 2);
    setup();
    assert.deepEqual(api('listSlots', DECEMBER).map(s => s.title), ['Уборка', 'Старая']);
    assert.match(google.log.join('\n'), /Старая: https:\S+#band=t /);
  });

  test('the API asks to run setup first', () => {
    assert.throws(() => createBackend().api('listSlots', DECEMBER), /запустите setup\(\)/);
  });
});

describe('requests and rights', () => {
  test('rejects unknown actions and broken bodies', () => {
    const room = createRoom();
    assert.throws(() => room.api('constructor'), /Неизвестное действие: constructor/);
    assert.equal(room.post('{').ok, false);
  });

  test('whoami tells who the link belongs to and never returns tokens', () => {
    const room = createRoom();
    assert.deepEqual(room.api('whoami', { token: room.admin }).me, { admin: true, name: 'Администратор' });
    assert.deepEqual(room.api('whoami', { token: room.alpha.token }).me,
      { bandId: room.alpha.id, name: 'Альфа', calendarId: room.alpha.calendarId });
    const viewer = room.api('whoami', { token: 'wrong' });
    assert.equal(viewer.me, null);
    assert.deepEqual(viewer.bands.map(b => Object.keys(b)), [['id', 'name', 'color'], ['id', 'name', 'color']]);
  });

  test('viewers cannot write, bands cannot touch other bands or manage bands', () => {
    const room = createRoom();
    const slot = weekly(room);
    const time = { start: at(18, '11:00'), end: at(18, '14:00') };
    for (const token of [undefined, 'wrong']) {
      assert.throws(() => room.api('createSlot', { token, ...time }), /только смотреть/);
      assert.throws(() => room.api('listBands', { token }), /только смотреть/);
    }
    const token = room.beta.token;
    assert.throws(() => room.api('moveSlot', { token, eventId: slot.id, ...time }), /своей группы/);
    assert.throws(() => room.api('deleteSlot', { token, eventId: slot.id }), /своей группы/);
    for (const action of ['listBands', 'addBand', 'updateBand', 'resetBandLink', 'deleteBand']) {
      assert.throws(() => room.api(action, { token, bandId: room.alpha.id, name: 'X', color: '#000000' }), /только администратору/);
    }
  });
});

describe('bands', () => {
  test('adding a band creates its public, colored calendar and its link', () => {
    const room = createRoom();
    const view = room.api('listBands', { token: room.admin });
    assert.equal(view.calendarId, room.mainId);
    assert.deepEqual(view.bands.map(b => b.name), ['Альфа', 'Бета']);
    assert.ok(view.bands[0].url.endsWith('#band=' + room.alpha.token));
    const [alpha, beta] = [room.alpha, room.beta].map(b => room.google.calendar(b.calendarId));
    assert.equal(alpha.summary, 'Репетиции: Альфа');
    assert.equal(alpha.acl.length, 1);
    assert.deepEqual(alpha.colors, { backgroundColor: '#1e88e5', foregroundColor: '#ffffff' });
    assert.equal(beta.colors.foregroundColor, '#000000');
  });

  test('checks names and colors', () => {
    const room = createRoom();
    const add = (name, color = '#123456') => () => room.api('addBand', { token: room.admin, name, color });
    assert.throws(add('  '), /от 1 до 40/);
    assert.throws(add(5), /от 1 до 40/);
    assert.throws(add('я'.repeat(41)), /от 1 до 40/);
    assert.throws(add('Новая', 'red'), /Неверный цвет/);
    assert.throws(add('Новая', null), /Неверный цвет/);
    assert.throws(add(' альфа '), /уже есть/);
  });

  test('renames and recolors a band and keeps its link', () => {
    const room = createRoom();
    room.api('updateBand', { token: room.admin, bandId: room.alpha.id, name: ' Гамма ', color: '#ffffff' });
    const band = room.band('Гамма');
    assert.equal(band.token, room.alpha.token);
    assert.equal(room.google.calendar(band.calendarId).summary, 'Репетиции: Гамма');
    assert.equal(room.google.calendar(band.calendarId).colors.backgroundColor, '#ffffff');
    assert.throws(() => room.api('updateBand', { token: room.admin, bandId: 'none', name: 'X', color: '#ffffff' }), /не найдена/);
  });

  test('manages a band that has no calendar yet', () => {
    const room = createRoom();
    room.google.properties.BAND_LIST = JSON.stringify([{ id: 'old', name: 'Старая', color: '#000000', token: 't' }]);
    room.api('updateBand', { token: room.admin, bandId: 'old', name: 'Другая', color: '#000000' });
    assert.throws(() => room.api('createSlot', { token: 't', start: at(18, '11:00'), end: at(18, '14:00') }), /Выберите группу/);
    assert.deepEqual(room.api('deleteBand', { token: room.admin, bandId: 'old' }).bands, []);
  });

  test('deleting a band moves its bookings to the main calendar and removes its calendar', () => {
    const room = createRoom();
    weekly(room);
    room.api('moveSlot', { token: room.alpha.token, eventId: slotOn(room, '12-24').id, start: at(25, '11:00'), end: at(25, '14:00') });
    room.api('deleteSlot', { token: room.alpha.token, eventId: slotOn(room, '12-31').id });
    room.api('deleteBand', { token: room.admin, bandId: room.alpha.id });
    assert.equal(room.google.calendars.has(room.alpha.calendarId), false);
    assert.deepEqual(starts(room), ['12-17 17:00', '12-25 11:00']);
    const [slot] = room.api('listSlots', { token: room.admin, ...DECEMBER });
    assert.deepEqual([slot.title, slot.color, slot.editable], ['Альфа', '#455a64', true]);
    assert.equal(room.api('whoami', { token: room.alpha.token }).me, null);
  });

  test('a failed move keeps the band and its calendar', () => {
    const room = createRoom();
    weekly(room);
    room.google.failOn = call => call === 'Events.move' && 'Backend Error';
    assert.throws(() => room.api('deleteBand', { token: room.admin, bandId: room.alpha.id }), /Backend Error/);
    assert.ok(room.band('Альфа'));
    assert.deepEqual(starts(room), ['12-17 17:00', '12-24 17:00', '12-31 17:00']);
  });

  test('keeps the band when Google shows an empty page or bookings stay behind', () => {
    const room = createRoom();
    weekly(room);
    const remove = () => room.api('deleteBand', { token: room.admin, bandId: room.alpha.id });
    // An occurrence that cannot be moved and did not travel with its series.
    room.google.leaveBehind = room.alpha.calendarId;
    assert.throws(remove, /Не все брони/);
    assert.ok(room.band('Альфа'));
    assert.ok(room.google.calendars.has(room.alpha.calendarId));
    room.google.leaveBehind = null;
    remove();
    assert.equal(room.google.calendars.has(room.alpha.calendarId), false);
    // Everything is in the main calendar, the booking left behind the first time too.
    assert.deepEqual(starts(room), ['12-17 17:00', '12-17 17:00', '12-24 17:00', '12-31 17:00']);
  });

  test('a new link replaces the old one', () => {
    const room = createRoom();
    const view = room.api('resetBandLink', { token: room.admin, bandId: room.alpha.id });
    const { token } = room.band('Альфа');
    assert.notEqual(token, room.alpha.token);
    assert.ok(view.bands[0].url.endsWith('#band=' + token));
    assert.equal(room.api('whoami', { token: room.alpha.token }).me, null);
    assert.equal(room.api('whoami', { token }).me.bandId, room.alpha.id);
    assert.equal(room.band('Бета').token, room.beta.token);
    assert.throws(() => room.api('resetBandLink', { token: room.admin, bandId: 'none' }), /не найдена/);
  });

  test('reports a busy lock', () => {
    const room = createRoom();
    room.google.lockFree = false;
    assert.throws(() => room.api('addBand', { token: room.admin, name: 'X', color: '#000000' }), /Сервер занят/);
  });
});

describe('listing', () => {
  test('returns every calendar, across pages, with rights of the caller', () => {
    const room = createRoom();
    const time = { start: at(18, '11:00'), end: at(18, '14:00') };
    for (const band of [room.alpha, room.alpha, room.beta]) room.api('createSlot', { token: band.token, ...time });
    room.google.Calendar.Events.insert({ summary: 'Закрыто', start: { date: '2026-12-20' }, end: { date: '2026-12-21' } }, room.mainId);
    room.google.Calendar.Events.insert({ start: { dateTime: time.start }, end: { dateTime: time.end } }, room.mainId);
    room.google.pageSize = 1;
    const list = token => room.api('listSlots', { token, ...DECEMBER });
    assert.deepEqual(list().map(s => [s.title, s.allDay, s.editable]), [
      ['Закрыто', true, false], ['Занято', false, false], ['Альфа', false, false], ['Альфа', false, false], ['Бета', false, false],
    ]);
    assert.deepEqual(list(room.alpha.token).map(s => s.editable), [false, false, true, true, false]);
    assert.deepEqual(list(room.admin).map(s => s.editable), [false, true, true, true, true]);
    assert.equal(list()[4].color, '#fdd835');
  });

  test('rejects a broken range', () => {
    const room = createRoom();
    assert.throws(() => room.api('listSlots', { from: 'x', to: DECEMBER.to }), /Неверное время: x/);
    assert.throws(() => room.api('listSlots', { from: DECEMBER.from }), /Неверное время/);
  });
});

describe('single bookings', () => {
  test('a band books, moves and deletes its own slot', () => {
    const room = createRoom();
    const token = room.alpha.token;
    const slot = room.api('createSlot', { token, start: at(18, '11:00'), end: at(18, '14:00'), bandId: room.beta.id });
    assert.deepEqual([slot.title, slot.editable, slot.allDay], ['Альфа', true, false]); // bandId counts for the admin only
    room.api('moveSlot', { token, eventId: slot.id, start: at(19, '14:00'), end: at(19, '15:30') });
    assert.deepEqual(starts(room), ['12-19 14:00']);
    assert.deepEqual(room.api('deleteSlot', { token, eventId: slot.id }), { id: slot.id });
    assert.deepEqual(starts(room), []);
    assert.throws(() => room.api('deleteSlot', { token, eventId: slot.id }), /больше нет/);
  });

  test('the admin books for a chosen band, also in the past', () => {
    const room = createRoom();
    const args = { token: room.admin, start: at('02', '11:00'), end: at('02', '14:00') };
    assert.throws(() => room.api('createSlot', args), /Выберите группу/);
    assert.equal(room.api('createSlot', { ...args, bandId: room.beta.id }).title, 'Бета');
  });

  test('checks times', () => {
    const room = createRoom();
    const book = (start, end) => () => room.api('createSlot', { token: room.alpha.token, start, end });
    assert.throws(book(at(18, '14:00'), at(18, '14:00')), /позже, чем начинается/);
    assert.throws(book(at(18, '08:00'), at(18, '20:01')), /не больше 12 часов/);
    assert.throws(book(at(16, '08:00'), at(16, '11:00')), /уже прошло/);
    assert.throws(book('soon', at(16, '11:00')), /Неверное время/);
  });

  test('rejects bad slot IDs and all-day events', () => {
    const room = createRoom();
    const remove = eventId => () => room.api('deleteSlot', { token: room.admin, eventId });
    for (const id of [undefined, 'event1', 'none/event1']) assert.throws(remove(id), /Не указана бронь/);
    const { id } = room.google.Calendar.Events.insert({ start: { date: '2026-12-20' }, end: { date: '2026-12-21' } }, room.mainId);
    assert.throws(remove('main/' + id), /на весь день/);
  });
});

describe('weekly bookings', () => {
  test('repeats up to and including the end date', () => {
    const room = createRoom();
    weekly(room);
    assert.deepEqual(starts(room, YEAR), ['12-17 17:00', '12-24 17:00', '12-31 17:00']);
    assert.ok(slotOn(room, '12-24').seriesId);
    assert.equal(slotOn(room, '12-24', room.beta.token).seriesId, undefined);
  });

  test('listing costs one Google call per calendar, however many series there are', () => {
    const room = createRoom();
    weekly(room);
    weekly(room);
    room.google.calls = [];
    room.api('listSlots', { token: room.admin, from: at(16, '00:00'), to: at(16, '01:00') });
    assert.deepEqual(room.google.calls, ['Events.list', 'Events.list', 'Events.list']);
    room.api('listSlots', { token: room.admin, ...DECEMBER });
    assert.ok(!room.google.calls.includes('Events.get'));
  });

  test('checks the end date', () => {
    const room = createRoom();
    assert.throws(() => weekly(room, at(16, '23:59')), /позже первой даты/);
    assert.throws(() => weekly(room, '2028-01-01T00:00:00Z'), /не дольше 366 дней/);
  });

  test('changes only this occurrence', () => {
    const room = createRoom();
    const token = room.alpha.token;
    weekly(room);
    room.api('moveSlot', { token, eventId: slotOn(room, '12-24').id, start: at(25, '11:00'), end: at(25, '14:00') });
    room.api('deleteSlot', { token, eventId: slotOn(room, '12-31').id, scope: 'this' });
    assert.deepEqual(starts(room), ['12-17 17:00', '12-25 11:00']);
  });

  test('changes this and following occurrences', () => {
    const room = createRoom();
    const slot = weekly(room);
    const moved = room.api('moveSlot', {
      token: room.alpha.token, eventId: slotOn(room, '12-24').id, scope: 'following',
      start: at(25, '11:00'), end: at(25, '14:00'), until: '2027-01-08T23:59:59+03:00',
    });
    assert.notEqual(moved.id, slot.id);
    assert.deepEqual(starts(room, YEAR), ['01-01 11:00', '01-08 11:00', '12-17 17:00', '12-25 11:00']);
  });

  describe('changing this and following keeps later one-off changes', () => {
    const jan = (day, time) => `2027-01-${day}T${time}:00+03:00`;
    /** Thursdays December 17 – January 28; January 7 deleted, January 14 moved to Friday 11:00–13:00. */
    function changed() {
      const room = createRoom();
      const token = room.alpha.token;
      weekly(room, jan(28, '23:59'));
      room.api('deleteSlot', { token, eventId: slotOn(room, '01-07').id });
      room.api('moveSlot', { token, eventId: slotOn(room, '01-14').id, start: jan(15, '11:00'), end: jan(15, '13:00') });
      return room;
    }
    const following = (room, day, start, end, until) => room.api('moveSlot', {
      token: room.alpha.token, eventId: slotOn(room, day).id, scope: 'following', start, end, until,
    });

    test('with a new time and a later end', () => {
      const room = changed();
      following(room, '12-24', at(25, '11:00'), at(25, '14:00'), '2027-02-05T23:59:59+03:00');
      assert.deepEqual(starts(room, YEAR), [
        '01-01 11:00', '01-15 11:00', '01-22 11:00', '01-29 11:00', '02-05 11:00', '12-17 17:00', '12-25 11:00',
      ]);
      const moved = slotOn(room, '01-15');
      assert.equal(local(moved.end), '01-15 13:00');
      assert.ok(moved.seriesId);
    });

    test('again and again', () => {
      const room = changed();
      following(room, '12-24', at(24, '17:00'), at(24, '20:00'), jan(28, '23:59'));
      following(room, '12-31', at(31, '18:00'), at(31, '21:00'), jan(28, '23:59'));
      assert.deepEqual(starts(room, YEAR), ['01-15 11:00', '01-21 18:00', '01-28 18:00', '12-17 17:00', '12-24 17:00', '12-31 18:00']);
    });

    test('but not past a new, earlier end', () => {
      const room = changed();
      following(room, '12-24', at(24, '17:00'), at(24, '20:00'), jan(10, '23:59'));
      assert.deepEqual(starts(room, YEAR), ['12-17 17:00', '12-24 17:00', '12-31 17:00']);
    });

    test('for a series with a number of repeats', () => {
      const room = createRoom();
      room.google.Calendar.Events.insert({
        start: { dateTime: at(17, '17:00') }, end: { dateTime: at(17, '20:00') }, recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4'],
      }, room.alpha.calendarId);
      room.api('deleteSlot', { token: room.alpha.token, eventId: slotOn(room, '12-31').id });
      following(room, '12-24', at(24, '17:00'), at(24, '20:00'), jan(14, '23:59'));
      assert.deepEqual(starts(room, YEAR), ['01-07 17:00', '01-14 17:00', '12-17 17:00', '12-24 17:00']);
    });
  });

  test('deletes this and following occurrences', () => {
    const room = createRoom();
    const token = room.alpha.token;
    weekly(room);
    room.api('deleteSlot', { token, eventId: slotOn(room, '12-24').id, scope: 'following' });
    assert.deepEqual(starts(room), ['12-17 17:00']);
    room.api('deleteSlot', { token, eventId: slotOn(room, '12-17').id, scope: 'following' });
    assert.deepEqual(starts(room), []);
    const single = room.api('createSlot', { token, start: at(18, '11:00'), end: at(18, '14:00') });
    assert.throws(() => room.api('deleteSlot', { token, eventId: single.id, scope: 'following' }), /не повторяется/);
  });

  test('ends a series made in Google Calendar with COUNT and excluded dates', () => {
    const room = createRoom();
    room.google.Calendar.Events.insert({
      start: { dateTime: at(17, '17:00') }, end: { dateTime: at(17, '20:00') },
      recurrence: ['EXDATE:20261224T140000Z', 'RRULE:FREQ=WEEKLY;COUNT=5'],
    }, room.alpha.calendarId);
    room.api('deleteSlot', { token: room.alpha.token, eventId: slotOn(room, '12-31').id, scope: 'following' });
    assert.deepEqual(starts(room, YEAR), ['12-17 17:00']);
  });

  test('tells the end of a series', () => {
    const untilOf = rule => {
      const room = createRoom();
      room.google.Calendar.Events.insert({
        start: { dateTime: at(17, '17:00') }, end: { dateTime: at(17, '20:00') }, recurrence: [rule],
      }, room.alpha.calendarId);
      const args = { eventId: slotOn(room, '12-17').id };
      assert.throws(() => room.api('seriesEnd', { token: room.beta.token, ...args }), /своей группы/);
      return room.api('seriesEnd', { token: room.alpha.token, ...args }).until;
    };
    assert.equal(untilOf('RRULE:FREQ=WEEKLY;UNTIL=20261231T205900Z'), '2026-12-31T20:59:00Z');
    assert.equal(untilOf('RRULE:FREQ=WEEKLY;UNTIL=20261231'), '2026-12-31T23:59:59Z');
    assert.equal(untilOf('RRULE:FREQ=WEEKLY'), null);
  });
});
