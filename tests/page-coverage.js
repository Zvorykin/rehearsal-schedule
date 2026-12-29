// Playwright reporter: lists the lines of docs/index.html scripts that no test ran.
// Each test attaches the V8 coverage of the page's inline scripts (see page.spec.js).
const fs = require('node:fs');
const path = require('node:path');

class PageCoverage {
  constructor() { this.scripts = new Map(); } // source -> Uint8Array, 1 where some test ran the code

  onTestEnd(test, result) {
    for (const { name, body } of result.attachments) {
      if (name !== 'coverage') continue;
      for (const { source, functions } of JSON.parse(body)) {
        const covered = new Uint8Array(source.length);
        // Ranges are nested, outer first, so an inner range overrides the outer one.
        for (const { ranges } of functions) {
          for (const { startOffset, endOffset, count } of ranges) covered.fill(count ? 1 : 0, startOffset, endOffset);
        }
        const total = this.scripts.get(source) || new Uint8Array(source.length);
        covered.forEach((value, i) => { if (value) total[i] = 1; });
        this.scripts.set(source, total);
      }
    }
  }

  onEnd() {
    const html = fs.readFileSync(path.join(__dirname, '..', 'docs', 'index.html'), 'utf8');
    let lines = 0;
    const missed = [];
    for (const [source, covered] of this.scripts) {
      const firstLine = html.slice(0, html.indexOf(source)).split('\n').length;
      let offset = 0;
      source.split('\n').forEach((line, i) => {
        const code = [...line].map((c, j) => j).filter(j => /[^\s(){};,]/.test(line[j]));
        if (code.length && !line.trim().startsWith('//')) {
          lines++;
          if (code.some(j => !covered[offset + j])) missed.push(`${firstLine + i}: ${line.trim()}`);
        }
        offset += line.length + 1;
      });
    }
    console.log(`\ndocs/index.html scripts: ${lines - missed.length} of ${lines} lines fully covered`);
    if (missed.length) console.log('Not fully covered:\n  ' + missed.join('\n  '));
  }
}

module.exports = PageCoverage;
