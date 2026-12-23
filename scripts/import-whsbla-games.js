#!/usr/bin/env node
// Import a WHSBLA season's games from the league export. Replaces the 2026 one-off
// scripts/import-whsbla.js for games (plan docs/plans-2026-12-19-whsbla-2027-importer.md).
//
//   python3 scripts/whsbla-extract.py --teams=DIR/Teams.xlsx --schedule=DIR/<schedule>.xlsx DIR/whsbla.json
//   node scripts/import-whsbla-games.js --season=2027 --input=DIR/whsbla.json --target=staging [--commit]
//
// Dry run by default: nothing is written, the report says what a commit would do.
// --commit writes everything in ONE transaction, or nothing. Production needs --prod as
// well as --commit: an accidental production import is refused, a deliberate one is not.
require('dotenv').config();
const fs = require('fs');

const arg = name => { const a = process.argv.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const fail = (msg, code = 2) => { console.error(`FATAL: ${msg}`); process.exit(code); };

const seasonRaw = arg('season');
if (!seasonRaw || !/^\d{4}$/.test(seasonRaw)) fail(`--season=YYYY is required (got ${JSON.stringify(seasonRaw)})`);
const SEASON = Number(seasonRaw);
if (SEASON < 2000 || SEASON > 2100) fail(`--season must be 2000–2100, got ${SEASON}`);
const INPUT = arg('input');
if (!INPUT || !fs.existsSync(INPUT)) fail(`--input=FILE (scripts/whsbla-extract.py output) is required and must exist (got ${JSON.stringify(INPUT)})`);
const COMMIT = process.argv.includes('--commit');
const DECISIONS = arg('decisions') || 'data/whsbla-2026/alias-decisions.json';

const db = require('../src/db');
const { importWhsblaGames } = require('../src/whsbla-games');

(async () => {
  if (db.targetLabel === 'prod' && COMMIT && !process.argv.includes('--prod')) {
    fail('resolved target is "prod". Pass --prod with --commit to import into production deliberately.', 1);
  }
  console.log(`\n=== import-whsbla-games — season ${SEASON} ===`);
  console.log(`target: ${db.targetDescription}`);
  console.log(`input:  ${INPUT}`);
  console.log(`mode:   ${COMMIT ? 'COMMIT (one transaction)' : 'DRY RUN (no writes)'}\n`);

  const payload = JSON.parse(fs.readFileSync(INPUT, 'utf8'));
  const decisions = JSON.parse(fs.readFileSync(DECISIONS, 'utf8')).decisions || [];
  const c = await db.getConnection();
  try {
    const R = await importWhsblaGames({ c, commit: COMMIT, season: SEASON, payload, decisions });
    console.log(JSON.stringify(R, null, 1));
    const p = R.playoffs;
    console.log(`\nplayoffs: ${p.total} games, ${p.complete ? 'complete' : 'in progress or none'}, ` +
      (p.failures.length ? `FAIL:\n  ${p.failures.join('\n  ')}` : 'structure OK'));
    console.log(`times: ${R.times.asListed} as listed, ${R.times.converted} converted from the venue clock, ` +
      `${R.times.placeholder} 3:33 placeholders → no time, ${R.times.dropped.length} dropped`);
    console.log(`games: insert ${R.inserted}, update ${R.updated}, take over ${R.takenOver} ` +
      `(${R.flippedOnTakeover} flipped), unchanged ${R.unchanged}, left to a higher source ${R.deferred} ` +
      `(${R.conflicts} conflicts); unresolved names ${R.unresolved.length}`);
    if (!COMMIT && (p.failures.length || R.sameDayDuplicates.length)) {
      console.log('\nA commit would be REFUSED for the reasons above.');
    }
  } catch (e) {
    console.error(`\n✗ ${e.message}${COMMIT ? '\n  rolled back: nothing was written' : ''}`);
    process.exitCode = 1;
  } finally {
    c.release();
    await db.end();
  }
})();
