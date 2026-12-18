// Generates src/Bands.js from bands.json. Apps Script projects cannot hold plain JSON files
// (only appsscript.json), so the band list is pushed as a JavaScript constant.
// Tokens are not here: they live in Script Properties (see setup() in src/Code.js).
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const bands = JSON.parse(fs.readFileSync(path.join(root, 'bands.json'), 'utf8'));

const ids = new Set();
for (const band of bands) {
  if (!/^[a-z0-9-]+$/.test(band.id)) throw new Error(`Band id must be lowercase letters, digits or "-": ${band.id}`);
  if (ids.has(band.id)) throw new Error(`Duplicate band id: ${band.id}`);
  if (!band.name) throw new Error(`Band ${band.id} has no name`);
  if (!/^#[0-9a-f]{6}$/i.test(band.color)) throw new Error(`Band ${band.id} color must be #rrggbb: ${band.color}`);
  ids.add(band.id);
}

const list = bands.map(({ id, name, color }) => ({ id, name, color }));
fs.writeFileSync(
  path.join(root, 'src', 'Bands.js'),
  `// Generated from bands.json by scripts/build-bands.js. Do not edit.\nconst BAND_LIST = ${JSON.stringify(list, null, 2)};\n`,
);
console.log(`src/Bands.js: ${list.length} bands`);
