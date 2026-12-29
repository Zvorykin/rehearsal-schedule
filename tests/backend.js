// Loads src/Code.js as Apps Script does (one global scope) on top of the fake Google services.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { FakeGoogle } = require('./fake-google');

const CODE = path.join(__dirname, '..', 'src', 'Code.js');
const NOW = '2026-12-16T12:00:00+03:00'; // a Wednesday

function createBackend() {
  const google = new FakeGoogle({ now: NOW });
  const context = vm.createContext(google.globals());
  // A file: URL as the name lets `node --test` report coverage of the script.
  vm.runInContext(fs.readFileSync(CODE, 'utf8'), context, { filename: pathToFileURL(CODE).href });

  const post = contents => JSON.parse(context.doPost({ postData: { contents } }).text);
  /** Calls an API action; returns its data or throws its error message. */
  const api = (action, args) => {
    const response = post(JSON.stringify({ action, ...args }));
    if (!response.ok) throw new Error(response.error);
    return response.data;
  };
  return { google, setup: () => context.setup(), post, api };
}

/** A set-up backend with two bands, Альфа and Бета. */
function createRoom() {
  const backend = createBackend();
  backend.setup();
  const { google, api } = backend;
  const admin = google.properties.ADMIN_TOKEN;
  api('addBand', { token: admin, name: 'Альфа', color: '#1e88e5' });
  api('addBand', { token: admin, name: 'Бета', color: '#fdd835' });
  const band = name => JSON.parse(google.properties.BAND_LIST).find(b => b.name === name);
  return { ...backend, admin, band, alpha: band('Альфа'), beta: band('Бета'), mainId: google.properties.CALENDAR_ID };
}

module.exports = { createBackend, createRoom, NOW };
