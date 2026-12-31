#!/usr/bin/env node
// seed-oregon-conferences.js — open Oregon's season rows for a new season, with conferences.
//
// Oregon's team_seasons rows carry the OHSLA conference (8 conferences, 41 teams in 2026,
// seeded once by db/migrate/section-c-seed.js). Nothing opens the next season's rows: the
// OHSLA scraper writes games, not membership. Without them, the moment the API flips to the
// new season every Oregon team has a null conference and the Rankings conference filter is
// empty.
//
// Two sources, and you pick one:
//
//   --carry-forward            copy each team's conference from the previous season. A
//                              PROVISIONAL list: OHSLA publishes the real one in early
//                              February, and a realignment would move teams.
//   --file=data/ohsla-YYYY-conferences.json
//                              OHSLA's published list: { "Conference Name": ["slug", ...] }.
//                              Every slug must be an Oregon team; every Oregon team that had
//                              a row last season must be listed (or named in "dropped").
//                              Overwrites a carried-forward conference.
//
//   node scripts/seed-oregon-conferences.js --season 2027 --carry-forward          # dry run
//   node scripts/seed-oregon-conferences.js --season 2027 --carry-forward --apply
//
// Dry run by default. --apply writes in ONE transaction. Wins/losses stay 0 until
// refreshWinLoss() computes them; it runs right after, so no team shows a stale record.
//
// Exit codes: 0 ok · 1 refused (a check failed) · 2 bad arguments.
require('dotenv').config();
const fs = require('fs');
const { defaultDivision } = require('./../src/config/states');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const CARRY = args.includes('--carry-forward');
function flag(name, fallback) {
  const eq = args.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.split('=').slice(1).join('=');
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
  return fallback;
}
const fail = (msg, code = 2) => { console.error(`[seed-oregon-conferences] FATAL: ${msg}`); process.exit(code); };

const SEASON = parseInt(flag('season', ''), 10);
const FILE = flag('file', null);
const PREV = SEASON - 1;

async function q(c, sql, p = []) { return (await c.execute(sql, p))[0]; }

// Pure: build the plan from last season's rows, this season's rows and the chosen source.
// Exported for scripts/test-seed-oregon-conferences.js.
function plan({ prevRows, curRows, teams, published, prevSeason = PREV }) {
  const bySlug = new Map(teams.map(t => [t.slug, t]));
  const cur = new Map(curRows.map(r => [r.team_id, r]));
  const problems = [];
  let target; // team_id -> conference
  if (published) {
    target = new Map();
    const seen = new Set();
    for (const [conf, slugs] of Object.entries(published.conferences || {})) {
      for (const slug of slugs) {
        const t = bySlug.get(slug);
        if (!t) { problems.push(`unknown Oregon slug '${slug}' in ${conf}`); continue; }
        if (seen.has(slug)) { problems.push(`'${slug}' listed twice`); continue; }
        seen.add(slug); target.set(t.id, conf);
      }
    }
    const dropped = new Set(published.dropped || []);
    for (const r of prevRows) {
      if (!target.has(r.team_id) && !dropped.has(r.slug)) {
        problems.push(`'${r.slug}' had a ${prevSeason} row but is not in the file (list it under "dropped" if it folded)`);
      }
    }
  } else {
    target = new Map(prevRows.map(r => [r.team_id, r.conference]));
  }
  const inserts = [], updates = [], unchanged = [];
  for (const [teamId, conf] of target) {
    const t = teams.find(x => x.id === teamId) || prevRows.find(x => x.team_id === teamId);
    const have = cur.get(teamId);
    if (!have) inserts.push({ teamId, slug: t.slug, conf });
    else if (have.conference === conf) unchanged.push({ teamId, slug: t.slug, conf });
    else if (have.conference && !published) unchanged.push({ teamId, slug: t.slug, conf: have.conference }); // never let a guess overwrite a set value
    else updates.push({ teamId, slug: t.slug, from: have.conference, conf });
  }
  return { inserts, updates, unchanged, problems };
}

async function main() {
  if (!Number.isInteger(SEASON) || SEASON < 2000 || SEASON > 2100) fail('--season YYYY is required');
  if (CARRY === !!FILE) fail('pass exactly one of --carry-forward or --file=PATH');
  const db = require('./../src/db'); // lazily: the unit test loads plan() with no database
  let published = null;
  if (FILE) {
    if (!fs.existsSync(FILE)) fail(`--file ${FILE} does not exist`);
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    published = raw.conferences ? raw : { conferences: raw };
  }
  const c = await db.getConnection();
  try {
    const teams = await q(c, `SELECT id, slug FROM teams WHERE state = 'OR'`);
    const prevRows = await q(c, `SELECT ts.team_id, t.slug, ts.conference, ts.division_id FROM team_seasons ts
      JOIN teams t ON t.id = ts.team_id WHERE t.state = 'OR' AND ts.season = ?`, [PREV]);
    const curRows = await q(c, `SELECT ts.team_id, ts.conference FROM team_seasons ts
      JOIN teams t ON t.id = ts.team_id WHERE t.state = 'OR' AND ts.season = ?`, [SEASON]);
    console.log(`\n══ seed Oregon conferences — season ${SEASON} from ${FILE ? FILE : `${PREV} (carry forward, PROVISIONAL)`} ══`);
    console.log(`target: ${db.targetDescription || db.targetLabel}`);
    console.log(`mode:   ${APPLY ? 'APPLY (one transaction)' : 'DRY RUN (no writes)'}`);
    console.log(`Oregon teams ${teams.length}; ${PREV} rows ${prevRows.length}; ${SEASON} rows ${curRows.length}\n`);
    if (!prevRows.length && !published) { console.error(`FAIL: no ${PREV} Oregon rows to carry forward`); process.exitCode = 1; return; }

    const p = plan({ prevRows, curRows, teams, published });
    const byConf = {};
    for (const x of [...p.inserts, ...p.updates, ...p.unchanged]) (byConf[x.conf] ||= []).push(x.slug);
    for (const conf of Object.keys(byConf).sort()) console.log(`   ${conf.padEnd(22)} ${byConf[conf].length}  ${byConf[conf].sort().join(', ')}`);
    console.log(`\ninsert ${p.inserts.length}, update ${p.updates.length}, unchanged ${p.unchanged.length}`);
    for (const u of p.updates) console.log(`   ${u.slug}: ${u.from ?? '(none)'} → ${u.conf}`);
    if (p.problems.length) {
      console.error(`\nREFUSED (${p.problems.length}):\n   ${p.problems.join('\n   ')}`);
      process.exitCode = 1; return;
    }
    if (!APPLY) { console.log('\ndry run: nothing written. Re-run with --apply.'); return; }

    const div = defaultDivision('OR');
    const prevDiv = new Map(prevRows.map(r => [r.team_id, r.division_id]));
    await c.beginTransaction();
    try {
      for (const x of p.inserts) {
        await c.execute(`INSERT INTO team_seasons (team_id, season, conference, division_id, division_source, wins, losses)
          VALUES (?, ?, ?, ?, NULL, 0, 0)`, [x.teamId, SEASON, x.conf, prevDiv.get(x.teamId) ?? div.id]);
      }
      for (const x of p.updates) {
        await c.execute(`UPDATE team_seasons SET conference = ? WHERE team_id = ? AND season = ?`, [x.conf, x.teamId, SEASON]);
      }
      await c.commit();
    } catch (e) { await c.rollback(); throw e; }
    await require('./../src/dual-write').refreshWinLoss(SEASON);
    const [{ n }] = await q(c, `SELECT COUNT(*) n FROM team_seasons ts JOIN teams t ON t.id = ts.team_id
      WHERE t.state = 'OR' AND ts.season = ? AND ts.conference IS NOT NULL`, [SEASON]);
    console.log(`\napplied: ${n} Oregon ${SEASON} rows with a conference; records recomputed`);
  } finally {
    c.release();
    await db.end();
  }
}

if (require.main === module) {
  main().catch(err => { console.error('[seed-oregon-conferences] FATAL:', err.message); process.exit(2); });
} else {
  module.exports = { plan };
}
