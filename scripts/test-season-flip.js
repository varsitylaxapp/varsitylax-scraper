#!/usr/bin/env node
//
// test-season-flip.js — the guards for the January season flip. No network, no database.
//   OHSLA: the season a team page shows (its rows carry no year).
//   cron:  CRON_SEASON_MONTHS parsing and the per-tick in-season decision.
//
//   node scripts/test-season-flip.js        EXIT 0 all pass · 1 a case failed
let failures = 0;
const check = (name, ok, detail) => { console.log(`   ${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail !== undefined ? '  — ' + detail : ''}`); if (!ok) failures++; };

// Stub the scraper's network and DB-free deps before loading it.
const { seasonShown } = require('../src/scrapers/ohsla');

console.log('\n1. OHSLA page season');
// Shape captured from ohsla.net/BHS/school.asp?id=20 on 2026-12-19 (document.body.textContent).
const page = (year) => `Info\n        \n        2027 Calendar\n \n        Coaching Opportunities\n` +
  `JV Schedule\n Schedule / Scores\n   Last Updated:   1/3/2026 \n    \n\n        ${year} Beaverton Beavers Schedule\n\n        \n\t  \nDate\tTime\tOpponent`;
check('2026 page → 2026 (the nav\'s "2027 Calendar" is not the season)', seasonShown(page(2026)) === 2026, seasonShown(page(2026)));
check('2027 page → 2027', seasonShown(page(2027)) === 2027);
check('multi-word team name', seasonShown('\n  2027 Lake Oswego - Riverdale Pacers Schedule\n') === 2027);
// The live HTML (2026-12-20): &nbsp; between words, CRLF line ends. The first deploy missed this.
const cheerio = require('cheerio');
const live = '<tr>\r\n<td>\r\n\r\n        <span class="h2Black">2026&nbsp;Beaverton&nbsp;Beavers Schedule</span>\r\n\r\n        </td></tr>';
const $ = cheerio.load(live);
check('live markup (&nbsp;, CRLF), body text → 2026', seasonShown($('body').text()) === 2026, seasonShown($('body').text()));
check('live markup, the h2Black span alone → 2026', seasonShown('\n' + $('span.h2Black').text() + '\n') === 2026);
check('no heading → null (warned, not refused)', seasonShown('Info\n2027 Calendar\nJV Schedule\nDate') === null);

console.log('\n2. cron season window');
// index.js runs the cron on require; read the two helpers from its source instead.
const src = require('fs').readFileSync(require.resolve('../src/index.js'), 'utf8');
const seasonMonths = eval('(' + src.match(/function seasonMonths[\s\S]*?\n}\n/)[0] + ')');
const inSeason = eval(src.match(/const inSeason = (.*);/)[1]);
const w = seasonMonths(undefined);
check('default is February–May', w.from === 2 && w.to === 5, JSON.stringify(w));
check('"3-5" accepted', JSON.stringify(seasonMonths('3-5')) === '{"from":3,"to":5}');
for (const bad of ['5-3', '0-5', '2-13', 'feb-may', '2']) {
  let threw = false; try { seasonMonths(bad); } catch { threw = true; }
  check(`"${bad}" stops the process at boot`, threw);
}
check('Feb 1 is in season', inSeason(new Date(2027, 1, 1, 12), w));
check('May 31 is in season', inSeason(new Date(2027, 4, 31, 12), w));
check('June 1 is not', !inSeason(new Date(2027, 5, 1, 12), w));
check('Jan 31 is not', !inSeason(new Date(2027, 0, 31, 12), w));

console.log(failures ? `\nFAIL — ${failures} check(s)` : '\nPASS — all checks');
process.exit(failures ? 1 : 0);
