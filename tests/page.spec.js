// Runs docs/index.html in a real browser against the real src/Code.js on fake Google services.
const path = require('node:path');
const { test: base, expect } = require('@playwright/test');
const { createRoom, NOW } = require('./backend');

const ROOT = path.join(__dirname, '..');
const PAGE = 'https://zvorykin.github.io/rehearsal-schedule/';
const CDN = {
  'https://cdn.jsdelivr.net/npm/fullcalendar@6.1.22/index.global.min.js': 'node_modules/fullcalendar/index.global.min.js',
  'https://cdn.jsdelivr.net/npm/@fullcalendar/core@6.1.22/locales/ru.global.min.js': 'node_modules/@fullcalendar/core/locales/ru.global.min.js',
};
const at = (day, time) => new Date(`2026-12-${day}T${time}:00+03:00`).toISOString();

const test = base.extend({
  room: async ({}, use) => {
    const room = createRoom();
    room.book = (band, day, start, end, until) => room.api('createSlot', { token: band.token, start: at(day, start), end: at(day, end), until });
    room.requests = []; // API requests of the page, in order
    room.reply = null; // async request => fulfill options, to fake a server failure
    await use(room);
  },
  page: async ({ page, context, room }, use, testInfo) => {
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.clock.setFixedTime(NOW);
    await context.route('**/*', async route => {
      const request = route.request();
      const headers = { 'access-control-allow-origin': '*' };
      const url = request.url();
      if (url.split(/[?#]/)[0] === PAGE) return route.fulfill({ path: path.join(ROOT, 'docs/index.html') });
      if (CDN[url]) return route.fulfill({ path: path.join(ROOT, CDN[url]), headers });
      if (!url.startsWith('https://script.google.com/')) return route.abort();
      const body = JSON.parse(request.postData());
      room.requests.push(body);
      const reply = room.reply && await room.reply(body);
      if (reply === 'offline') return route.abort();
      return route.fulfill(reply ? { headers, ...reply } : { headers, json: room.post(request.postData()) });
    });
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await use(page);
    const coverage = (await page.coverage.stopJSCoverage()).filter(entry => entry.url.startsWith(PAGE));
    await testInfo.attach('coverage', { body: JSON.stringify(coverage), contentType: 'application/json' });
    expect(errors).toEqual([]);
  },
});

const slot = (page, name) => page.locator('.fc-event', { hasText: name });
const actions = room => room.requests.map(r => r.action);
async function open(page, token, who) {
  await page.goto(PAGE + (token ? '#band=' + token : ''));
  await expect(page.locator('#who')).toContainText(who || (token ? 'Бронирование' : 'Только просмотр'));
  await loaded(page);
}
/** Waits until the grid takes clicks again: the loading overlay fades out after the class is gone. */
async function loaded(page) {
  await expect(page.locator('#calendar')).not.toHaveClass(/loading/);
  await expect.poll(() => page.evaluate(() =>
    getComputedStyle(document.querySelector('.fc-view-harness'), '::before').visibility)).toBe('hidden');
}
/** Middle of the grid cell for a December day and a period's start time. */
async function cell(page, day, time) {
  const column = await page.locator(`.fc-timegrid-col[data-date="2026-12-${day}"]`).boundingBox();
  const row = await page.locator(`.fc-timegrid-slot-lane[data-time="${time}:00"]`).boundingBox();
  return { x: column.x + column.width / 2, y: row.y + row.height / 2 };
}
async function clickCell(page, day, time) {
  const { x, y } = await cell(page, day, time);
  await page.mouse.click(x, y);
}

test.describe('view-only link', () => {
  test('shows bookings and bands, but opens no dialog', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00');
    room.book(room.beta, 18, '11:00', '14:00');
    await open(page);
    await expect(page.locator('#legend span')).toHaveText(['Альфа', 'Бета']);
    await expect(slot(page, 'Альфа')).toContainText('17:00');
    await expect(slot(page, 'Альфа')).toHaveCSS('background-color', 'rgb(30, 136, 229)');
    await expect(slot(page, 'Бета').locator('.fc-event-main')).toHaveCSS('color', 'rgb(33, 33, 33)'); // dark text on yellow
    await slot(page, 'Альфа').click();
    await clickCell(page, 18, '17:00');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(page.locator('#bands-open')).toBeHidden();
  });

  test('switches the theme and remembers it', async ({ page }) => {
    await open(page);
    const root = page.locator('html');
    const button = page.locator('#theme');
    await expect(button).toHaveText('◐ Авто');
    await button.click();
    await expect(button).toHaveText('☀ Светлая');
    await button.click();
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await page.reload();
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await button.click();
    await expect(root).toHaveAttribute('data-theme', 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(root).toHaveAttribute('data-theme', 'dark');
    await button.click();
    await expect(root).toHaveAttribute('data-theme', 'light');
  });

  test('moves between weeks and shows the month', async ({ page, room }) => {
    room.book(room.alpha, 24, '17:00', '20:00');
    await open(page);
    await expect(slot(page, 'Альфа')).toHaveCount(0);
    await page.locator('.fc-next-button').click();
    await expect(slot(page, 'Альфа')).toHaveCount(1);
    await page.locator('.fc-dayGridMonth-button').click();
    await expect(slot(page, 'Альфа')).toHaveCount(1);
  });
});

test.describe('band link', () => {
  test('books a period from the grid', async ({ page, room }) => {
    await open(page, room.alpha.token);
    await clickCell(page, 18, '17:00');
    await expect(page.locator('#slot-title')).toHaveText('Новая бронь: Альфа');
    await expect(page.locator('#slot-title')).toBeFocused();
    await expect(page.locator('#slot-band-row')).toBeHidden();
    await expect(page.locator('#slot-date')).toHaveValue('2026-12-18');
    await expect(page.locator('#slot-start')).toHaveValue('17:00');
    await page.locator('#slot-end').fill('19:30');
    await page.locator('#slot-save').click();
    await expect(page.locator('#slot-dialog')).toBeHidden();
    await expect(slot(page, 'Альфа')).toContainText('17:00 - 19:30');
  });

  test('books a weekly series from the all-day row', async ({ page, room }) => {
    await open(page, room.alpha.token);
    await page.locator('.fc-daygrid-day[data-date="2026-12-18"]').click();
    await expect(page.locator('#slot-start')).toHaveValue('08:00');
    await expect(page.locator('#slot-until-row')).toBeHidden();
    await page.locator('#slot-repeat').check();
    await expect(page.locator('#slot-until')).toHaveValue('2027-03-12');
    await page.locator('#slot-until').fill('');
    await page.locator('#slot-save').click();
    await expect(page.locator('#slot-error')).toHaveText('Выберите дату последней еженедельной брони.');
    await page.locator('#slot-until').fill('2026-12-25');
    await page.locator('#slot-save').click();
    await expect(slot(page, 'Альфа')).toHaveCount(1);
    await page.locator('.fc-next-button').click();
    await expect(slot(page, 'Альфа')).toHaveCount(1);
    await page.locator('.fc-next-button').click();
    await expect(slot(page, 'Альфа')).toHaveCount(0);
  });

  test('keeps the dialog open with the reason when a booking is refused', async ({ page, room }) => {
    await open(page, room.alpha.token);
    await clickCell(page, 15, '11:00');
    await page.locator('#slot-end').fill('10:00');
    await page.locator('#slot-save').click();
    await expect(page.locator('#slot-error')).toHaveText('Время окончания должно быть позже времени начала.');
    await page.locator('#slot-end').fill('14:00');
    await page.locator('#slot-save').click();
    await expect(page.locator('#slot-error')).toHaveText('Это время уже прошло.');
    await expect(page.locator('#slot-save')).toBeEnabled();
    await page.locator('#slot-cancel').click();
    await expect(page.locator('#slot-dialog')).toBeHidden();
  });

  test('edits and deletes its own booking only', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00');
    room.book(room.beta, 18, '11:00', '14:00');
    await open(page, room.alpha.token);
    await slot(page, 'Бета').click();
    await expect(page.locator('#slot-dialog')).toBeHidden();
    await slot(page, 'Альфа').click();
    await expect(page.locator('#slot-title')).toHaveText('Альфа');
    await expect(page.locator('#slot-repeat-row')).toBeHidden();
    await page.locator('#slot-date').fill('2026-12-19');
    await page.locator('#slot-save').click();
    await expect(page.locator('.fc-timegrid-col[data-date="2026-12-19"] .fc-event')).toHaveCount(1);
    await slot(page, 'Альфа').click();
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#slot-delete').click();
    await expect(page.locator('#slot-dialog')).toBeVisible();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#slot-delete').click();
    await expect(slot(page, 'Альфа')).toHaveCount(0);
  });

  test('changes and deletes this and following occurrences', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00', '2027-01-14T23:59:59+03:00');
    await open(page, room.alpha.token);
    await slot(page, 'Альфа').click();
    await expect(page.locator('#slot-title')).toHaveText('Альфа (каждую неделю)');
    await expect(page.locator('#slot-until-row')).toBeHidden();
    await page.getByLabel('Эту и следующие даты').check();
    await expect(page.locator('#slot-until')).toHaveValue('2027-01-14');
    await page.locator('#slot-date').fill('2026-12-18');
    await page.locator('#slot-save').click();
    await expect(page.locator('.fc-timegrid-col[data-date="2026-12-18"] .fc-event')).toHaveCount(1);
    await page.locator('.fc-next-button').click();
    await page.locator('.fc-timegrid-col[data-date="2026-12-25"] .fc-event').click();
    await page.getByLabel('Эту и следующие даты').check();
    page.once('dialog', dialog => {
      expect(dialog.message()).toContain('все следующие');
      dialog.accept();
    });
    await page.locator('#slot-delete').click();
    await expect(slot(page, 'Альфа')).toHaveCount(0);
  });

  test('suggests an end date for a series that never ends', async ({ page, room }) => {
    room.google.Calendar.Events.insert({
      start: { dateTime: at(17, '17:00') }, end: { dateTime: at(17, '20:00') }, recurrence: ['RRULE:FREQ=WEEKLY'],
    }, room.alpha.calendarId);
    await open(page, room.alpha.token);
    await slot(page, 'Альфа').click();
    await page.getByLabel('Эту и следующие даты').check();
    await expect(page.locator('#slot-until')).toHaveValue('2027-03-11');
  });

  test('drags a booking to another period and puts it back when refused', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00');
    await open(page, room.alpha.token);
    const drag = async (from, to) => {
      const [a, b] = [await cell(page, ...from), await cell(page, ...to)];
      await page.mouse.move(a.x, a.y);
      await page.mouse.down();
      await page.mouse.move(b.x, b.y, { steps: 8 });
      await page.mouse.up();
    };
    await drag([17, '17:00'], [18, '11:00']);
    await expect(page.locator('.fc-timegrid-col[data-date="2026-12-18"] .fc-event')).toContainText('11:00 - 14:00');
    await expect(page.locator('#status')).toBeEmpty();
    expect(room.requests.at(-1)).toMatchObject({ action: 'moveSlot', start: at(18, '11:00'), end: at(18, '14:00') });
    await drag([18, '11:00'], [15, '11:00']);
    await expect(page.locator('#error')).toHaveText('Это время уже прошло.');
    await expect(page.locator('.fc-timegrid-col[data-date="2026-12-18"] .fc-event')).toHaveCount(1);
  });

  test('links to its own calendar', async ({ page, room }) => {
    await open(page, room.alpha.token);
    const id = encodeURIComponent(room.alpha.calendarId);
    await expect(page.getByRole('link', { name: 'В Google Календарь' })).toHaveAttribute('href', 'https://calendar.google.com/calendar/r?cid=' + id);
    const copy = page.getByRole('button', { name: 'Копировать iCal' });
    await copy.click();
    await expect(copy).toHaveText('Скопировано');
    await expect(copy).toHaveText('Копировать iCal');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('/ical/' + id);
  });
});

test.describe('admin link', () => {
  const openBands = async page => {
    await page.locator('#bands-open').click();
    await expect(page.locator('#bands-dialog')).toBeVisible();
  };
  const row = (page, name) => page.locator('#bands-list li').filter({ has: page.getByLabel('Название: ' + name, { exact: true }) });

  test('books for a chosen band', async ({ page, room }) => {
    await open(page, room.admin);
    await clickCell(page, 18, '17:00');
    await expect(page.locator('#slot-title')).toHaveText('Новая бронь');
    await page.locator('#slot-band').selectOption({ label: 'Бета' });
    await page.locator('#slot-save').click();
    await expect(slot(page, 'Бета')).toHaveCount(1);
  });

  test('adds, renames and deletes bands', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00');
    await open(page, room.admin);
    await openBands(page);
    await page.locator('#band-name').fill('Гамма');
    await page.locator('#band-form button').click();
    await expect(row(page, 'Гамма')).toHaveCount(1);
    await expect(page.locator('#band-name')).toHaveValue('');
    await expect(page.locator('#legend span')).toHaveText(['Альфа', 'Бета', 'Гамма']);

    await page.locator('#band-name').fill('альфа');
    await page.locator('#band-form button').click();
    await expect(page.locator('#bands-error')).toHaveText('Группа «альфа» уже есть.');
    await expect(page.locator('#band-name')).toHaveValue('альфа');

    await row(page, 'Альфа').getByLabel('Название').fill('Омега');
    await row(page, 'Альфа').getByRole('button', { name: 'Сохранить' }).click();
    await expect(row(page, 'Омега')).toHaveCount(1);
    await expect(page.locator('#bands-error')).toBeEmpty();
    await expect(slot(page, 'Омега')).toHaveCount(1);

    page.once('dialog', dialog => dialog.dismiss());
    await row(page, 'Омега').getByRole('button', { name: 'Удалить' }).click();
    await expect(row(page, 'Омега')).toHaveCount(1);
    page.once('dialog', dialog => dialog.accept());
    await row(page, 'Омега').getByRole('button', { name: 'Удалить' }).click();
    await expect(row(page, 'Омега')).toHaveCount(0);
    await expect(slot(page, 'Альфа')).toHaveCSS('background-color', 'rgb(69, 90, 100)');
    await page.locator('#bands-close').click();
    await expect(page.locator('#bands-dialog')).toBeHidden();
  });

  test('lists a band that has no calendar yet', async ({ page, room }) => {
    room.google.properties.BAND_LIST = JSON.stringify([{ id: 'old', name: 'Старая', color: '#000000', token: 't' }]);
    await open(page, room.admin);
    await openBands(page);
    await expect(row(page, 'Старая').getByRole('link')).toHaveCount(0);
  });

  test('copies a band link that works', async ({ page, room }) => {
    await open(page, room.admin);
    await openBands(page);
    await row(page, 'Бета').getByRole('button', { name: 'Копировать ссылку' }).click();
    const url = await page.evaluate(() => navigator.clipboard.readText());
    await page.goto('about:blank');
    await page.goto(url);
    await expect(page.locator('#who')).toHaveText('Бронирование: Бета');
  });

  test('replaces a band link', async ({ page, room }) => {
    await open(page, room.admin);
    await openBands(page);
    const button = row(page, 'Альфа').getByRole('button', { name: 'Новая ссылка' });
    page.once('dialog', dialog => dialog.dismiss());
    await button.click();
    expect(room.band('Альфа').token).toBe(room.alpha.token);
    page.once('dialog', dialog => dialog.accept());
    await button.click();
    await expect(page.locator('#bands-note')).toContainText('Новая ссылка группы «Альфа» готова');
    await row(page, 'Альфа').getByRole('button', { name: 'Копировать ссылку' }).click();
    const url = await page.evaluate(() => navigator.clipboard.readText());
    expect(url).toBe(PAGE + '#band=' + room.band('Альфа').token);
    expect(url).not.toContain(room.alpha.token);
    await page.locator('#bands-close').click();
    await openBands(page);
    await expect(page.locator('#bands-note')).toBeEmpty();
  });

  test('shows why the dialog did not open', async ({ page, room }) => {
    await open(page, room.admin);
    room.reply = ({ action }) => action === 'listBands' && 'offline';
    await page.locator('#bands-open').click();
    await expect(page.locator('#error')).toHaveText('Нет связи с сервером. Попробуйте ещё раз.');
    await expect(page.locator('#bands-open')).toBeEnabled();
  });
});

test.describe('loading', () => {
  test('greys out the grid and ignores clicks until the server answers', async ({ page, room }) => {
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    room.reply = () => wait;
    await page.goto(PAGE + '#band=' + room.alpha.token);
    await expect(page.locator('#calendar')).toHaveClass(/loading/);
    await clickCell(page, 18, '17:00');
    await expect(page.locator('#slot-dialog')).toBeHidden();
    release();
    await expect(page.locator('#calendar')).not.toHaveClass(/loading/);
  });

  test('shows that the server cannot be reached', async ({ page, room }) => {
    room.reply = () => 'offline';
    await page.goto(PAGE);
    await expect(page.locator('#error')).toHaveText('Нет связи с сервером. Попробуйте ещё раз.');
  });
});

test.describe('links', () => {
  test('an old ?band= link works and becomes a #band= link', async ({ page, room }) => {
    await page.goto(PAGE + '?band=' + room.alpha.token);
    await expect(page.locator('#who')).toHaveText('Бронирование: Альфа');
    expect(page.url()).toBe(PAGE + '#band=' + room.alpha.token);
  });

  test("another band's link opened in the same tab takes effect", async ({ page, room }) => {
    await open(page, room.alpha.token);
    await page.evaluate(token => { location.hash = 'band=' + token; }, room.beta.token);
    await expect(page.locator('#who')).toHaveText('Бронирование: Бета');
  });
});

test.describe('speed', () => {
  const lists = room => room.requests.filter(r => r.action === 'listSlots');
  const settle = page => page.waitForTimeout(300);

  test('one request covers the week and its neighbours', async ({ page, room }) => {
    room.book(room.alpha, 24, '17:00', '20:00');
    await open(page);
    await settle(page);
    expect(lists(room).map(({ from, to }) => [from, to])).toEqual([['2026-12-06T21:00:00.000Z', '2026-12-27T21:00:00.000Z']]);
    room.reply = () => 'offline'; // the next week is already here; loading ahead fails silently
    await page.locator('.fc-next-button').click();
    await expect(slot(page, 'Альфа')).toHaveCount(1);
    await settle(page);
    expect(lists(room)).toHaveLength(2);
    await expect(page.locator('#error')).toBeEmpty();
    room.reply = null;
    await page.locator('.fc-next-button').click();
    await settle(page);
    expect(lists(room)).toHaveLength(3);
  });

  test('the next visit shows the last schedule at once, read-only until the server answers', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00');
    await open(page, room.alpha.token);
    await page.goto('about:blank');
    room.book(room.alpha, 18, '17:00', '20:00');
    let release;
    const wait = new Promise(resolve => { release = resolve; });
    room.reply = ({ action }) => action === 'listSlots' && wait;
    await open(page, room.alpha.token);
    await expect(slot(page, 'Альфа')).toHaveCount(1);
    await expect(page.locator('#status')).toHaveText('Обновление…');
    await slot(page, 'Альфа').click();
    await expect(page.locator('#slot-dialog')).toBeHidden();
    release();
    await expect(slot(page, 'Альфа')).toHaveCount(2);
    await expect(page.locator('#status')).toBeEmpty();
    await slot(page, 'Альфа').first().click();
    await expect(page.locator('#slot-dialog')).toBeVisible();
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(room.alpha.token);
  });

  test('the saved schedule stays when the server cannot be reached, with the reason', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00');
    await open(page);
    await page.goto('about:blank');
    room.reply = ({ action }) => action === 'listSlots' && 'offline';
    await open(page);
    await expect(slot(page, 'Альфа')).toHaveCount(1);
    await expect(page.locator('#error')).toHaveText('Нет связи с сервером. Попробуйте ещё раз.');
    room.reply = null;
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await expect(page.locator('#error')).toBeEmpty();
  });

  test('the end of a series loads when its dialog opens', async ({ page, room }) => {
    room.book(room.alpha, 17, '17:00', '20:00', '2027-01-14T23:59:59+03:00');
    await open(page, room.alpha.token);
    let release;
    room.reply = ({ action }) => action === 'seriesEnd' && new Promise(resolve => { release = resolve; });
    await slot(page, 'Альфа').click();
    await page.getByLabel('Эту и следующие даты').check();
    await expect(page.locator('#slot-until')).toBeDisabled();
    await page.locator('#slot-save').click();
    await expect(page.locator('#slot-error')).toHaveText('Дата окончания ещё загружается.');
    // The answer for a dialog that was closed must not reach the next one.
    await page.locator('#slot-cancel').click();
    await clickCell(page, 18, '11:00');
    await page.locator('#slot-repeat').check();
    release();
    await settle(page);
    await expect(page.locator('#slot-until')).toHaveValue('2027-03-12');
    await page.locator('#slot-cancel').click();

    room.reply = ({ action }) => action === 'seriesEnd' && 'offline';
    await slot(page, 'Альфа').click();
    await page.getByLabel('Эту и следующие даты').check();
    await expect(page.locator('#slot-error')).toHaveText('Нет связи с сервером. Попробуйте ещё раз.');
    await expect(page.locator('#slot-until')).toBeEnabled();
    await expect(page.locator('#slot-until')).toHaveValue('');
  });
});

test.describe('recovery', () => {
  const visible = page => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });

  test('coming back to the page reloads an old schedule, not a fresh one', async ({ page, room }) => {
    await open(page);
    room.book(room.alpha, 17, '17:00', '20:00');
    const loads = () => actions(room).filter(a => a === 'listSlots').length;
    await expect.poll(loads).toBeGreaterThan(0);
    await page.waitForTimeout(300);
    const before = loads();
    await page.clock.setFixedTime('2026-12-16T12:01:00+03:00');
    await visible(page);
    await page.waitForTimeout(300);
    expect(loads()).toBe(before);
    await page.clock.setFixedTime('2026-12-16T12:03:00+03:00');
    await visible(page);
    await expect(slot(page, 'Альфа')).toHaveCount(1);
  });

  test('a load error goes away after the next good load', async ({ page, room }) => {
    await open(page);
    room.reply = () => 'offline';
    await page.clock.setFixedTime('2026-12-16T12:03:00+03:00');
    await visible(page);
    await expect(page.locator('#error')).toHaveText('Нет связи с сервером. Попробуйте ещё раз.');
    room.reply = null;
    await visible(page);
    await expect(page.locator('#error')).toBeEmpty();
  });

  test('a good load keeps errors of other actions', async ({ page, room }) => {
    room.reply = ({ action }) => action === 'whoami' && 'offline';
    await page.goto(PAGE);
    await loaded(page);
    await page.locator('.fc-next-button').click();
    await loaded(page);
    await expect(page.locator('#error')).toHaveText('Нет связи с сервером. Попробуйте ещё раз.');
  });

  test('a Google error page gives a readable message', async ({ page, room }) => {
    room.reply = () => ({ status: 200, contentType: 'text/html', body: '<!DOCTYPE html><title>Error</title>' });
    await page.goto(PAGE);
    await expect(page.locator('#error')).toHaveText('Сервер ответил ошибкой. Попробуйте ещё раз.');
  });
});

test.describe('swipe', () => {
  const title = page => page.locator('.fc-toolbar-title');
  async function mouseSwipe(page, dx, dy = 0) {
    const { x, y } = await cell(page, 17, '11:00');
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 6 });
    await page.mouse.up();
  }

  test('a mouse drag opens the next or previous week, not the dialog', async ({ page, room }) => {
    await open(page, room.alpha.token);
    const current = await title(page).textContent();
    await mouseSwipe(page, -200);
    await expect(title(page)).not.toHaveText(current);
    await expect(page.locator('.fc-timegrid-col[data-date="2026-12-21"]')).toHaveCount(1);
    await page.locator('.fc-prev-button').click();
    await expect(title(page)).toHaveText(current);
    await mouseSwipe(page, 200);
    await expect(page.locator('.fc-timegrid-col[data-date="2026-12-07"]')).toHaveCount(1);
    await expect(page.locator('#slot-dialog')).toBeHidden();
  });

  test('a short or vertical drag keeps the week', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);
    const current = await title(page).textContent();
    await mouseSwipe(page, 30);
    await mouseSwipe(page, 20, 150);
    await expect(title(page)).toHaveText(current);
  });

  test.describe('mouse wheel', () => {
    test.use({ viewport: { width: 1280, height: 1000 } });
    const day = (page, date) => page.locator(`.fc-timegrid-col[data-date="2026-12-${date}"]`);
    const pause = page => page.waitForTimeout(250); // ends a turn of the wheel
    async function overGrid(page) {
      const { x, y } = await cell(page, 17, '11:00');
      await page.mouse.move(x, y);
    }

    test('down opens the next week, up the previous one', async ({ page }) => {
      await open(page);
      await overGrid(page);
      await page.mouse.wheel(0, 100);
      await expect(day(page, 21)).toHaveCount(1);
      await pause(page);
      await page.mouse.wheel(0, -100);
      await expect(day(page, 14)).toHaveCount(1);
      await pause(page);
      await page.mouse.wheel(-100, 0);
      await expect(day(page, '07')).toHaveCount(1);
    });

    test('many events of one turn change one week', async ({ page }) => {
      await open(page);
      await page.evaluate(() => {
        const grid = document.querySelector('.fc-view-harness');
        for (let i = 0; i < 20; i++) grid.dispatchEvent(new WheelEvent('wheel', { deltaY: 20, bubbles: true, cancelable: true }));
      });
      await expect(day(page, 21)).toHaveCount(1);
    });

    test('a tiny turn, zoom, a held button and the toolbar keep the week', async ({ page }) => {
      await open(page);
      await overGrid(page);
      await page.mouse.wheel(0, 10);
      await pause(page);
      // Playwright's own wheel events never say that a button is held.
      await page.evaluate(() => {
        for (const state of [{ ctrlKey: true }, { buttons: 1 }]) {
          document.querySelector('.fc-view-harness')
            .dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true, ...state }));
        }
      });
      await page.locator('.fc-toolbar-title').hover();
      await page.mouse.wheel(0, 100);
      await pause(page);
      await expect(day(page, 14)).toHaveCount(1);
    });

    test('a page taller than the window scrolls first', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 400 });
      await open(page);
      await page.mouse.move(640, 350);
      await page.mouse.wheel(0, 2000);
      await expect.poll(() => page.evaluate(() => {
        const { scrollTop, clientHeight, scrollHeight } = document.scrollingElement;
        return scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 1;
      })).toBe(true);
      await expect(day(page, 14)).toHaveCount(1);
      await pause(page);
      await page.mouse.wheel(0, 100);
      await expect(day(page, 21)).toHaveCount(1);
    });
  });

  test.describe('on a phone', () => {
    test.use({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });

    test('shows three days, swipes by finger and cancels on a second finger', async ({ page, room }) => {
      room.book(room.alpha, 17, '11:00', '14:00');
      await open(page, room.alpha.token);
      await expect(page.locator('.fc-timegrid-col[data-date]')).toHaveCount(3);
      await expect(page.locator('.fc-timegrid-slot-label').first()).toHaveText('08–11');
      const cdp = await page.context().newCDPSession(page);
      const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
      const { x, y } = await cell(page, 17, '11:00');

      await touch('touchStart', [x, y]);
      await touch('touchMove', [x - 40, y]);
      await touch('touchMove', [x - 90, y]);
      await touch('touchStart', [x - 90, y], [x, y + 100]);
      await touch('touchEnd');
      await expect(page.locator('.fc-timegrid-col[data-date="2026-12-16"]')).toHaveCount(1);

      await page.waitForTimeout(350);
      await touch('touchStart', [x, y]);
      await touch('touchMove', [x - 40, y]);
      await touch('touchMove', [x - 100, y]);
      await touch('touchEnd');
      await expect(page.locator('.fc-timegrid-col[data-date="2026-12-19"]')).toHaveCount(1);
      await expect(page.locator('#slot-dialog')).toBeHidden();
    });

    test('a cancelled touch keeps the days', async ({ page }) => {
      await open(page);
      const cdp = await page.context().newCDPSession(page);
      const { x, y } = await cell(page, 17, '11:00');
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 100, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      await expect(page.locator('.fc-timegrid-col[data-date="2026-12-16"]')).toHaveCount(1);
    });

    test('a long press moves a booking', async ({ page, room }) => {
      room.book(room.alpha, 17, '11:00', '14:00');
      await open(page, room.alpha.token);
      const cdp = await page.context().newCDPSession(page);
      const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })) });
      const [a, b] = [await cell(page, 17, '11:00'), await cell(page, 17, '17:00')];
      await touch('touchStart', [a.x, a.y]);
      await page.waitForTimeout(500);
      for (const part of [0.3, 0.6, 1]) await touch('touchMove', [a.x, a.y + (b.y - a.y) * part]);
      await touch('touchEnd');
      await expect.poll(() => actions(room)).toContain('moveSlot');
      await expect(page.locator('.fc-event-mirror')).toHaveCount(0);
      await expect(slot(page, 'Альфа')).toContainText('17:00');
    });

    test('a wider window gets the week view', async ({ page }) => {
      await open(page);
      await page.setViewportSize({ width: 1000, height: 800 });
      await expect(page.locator('.fc-timegrid-col[data-date]')).toHaveCount(7);
      await page.setViewportSize({ width: 390, height: 800 });
      await expect(page.locator('.fc-timegrid-col[data-date]')).toHaveCount(3);
    });
  });
});
