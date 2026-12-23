#!/usr/bin/env node
//
// test-whsbla-games.js — the 2027 WHSBLA game importer: write rule, takeover by row id,
// one transaction, playoff gate, and time-zone independence.
// No network, no database: the connection is an in-memory fake.
//
//   node scripts/test-whsbla-games.js
//
// The whole file runs twice, under TZ=America/Los_Angeles and TZ=UTC, and the two runs must
// print the same results. EXIT 0 all cases pass · 1 a case failed
const { spawnSync } = require('child_process');

if (!process.env.WHSBLA_TEST_CHILD) {
  const run = tz => spawnSync(process.execPath, [__filename], { env: { ...process.env, TZ: tz, WHSBLA_TEST_CHILD: '1' }, encoding: 'utf8' });
  const la = run('America/Los_Angeles'), utc = run('UTC');
  process.stdout.write(la.stdout);
  console.log('\n   For contrast:'); process.stdout.write(la.stderr + utc.stderr);
  console.log('\n7. the same run under TZ=UTC');
  const same = la.stdout === utc.stdout;
  console.log(`   ${same ? 'ok  ' : 'FAIL'}  identical output under America/Los_Angeles and UTC`);
  if (!same) console.log(utc.stdout);
  process.exit(la.status === 0 && utc.status === 0 && same ? 0 : 1);
}

let failures = 0;
const check = (name, ok, detail) => { console.log(`   ${ok ? 'ok  ' : 'FAIL'}  ${name}${!ok && detail ? '  — ' + detail : ''}`); if (!ok) failures++; };
const J = JSON.stringify;
const { decideWhsbla, incoming } = require('../src/whsbla-games/decide');
const { importWhsblaGames, checkPlayoffs } = require('../src/whsbla-games');

const PRIO = new Map([['ohsla', 100], ['whsbla', 90], ['laxnumbers', 50]]);
const SNO = 1, JUA = 2, ROO = 3, ORT = 9;   // Snohomish, Juanita, Roosevelt, an Oregon team

// ── an in-memory MySQL, just enough of it ─────────────────────────────────────
function fakeDb() {
  const db = {
    teams: [{ id: SNO, slug: 'snohomish_wa', name: 'Snohomish', state: 'WA' },
            { id: JUA, slug: 'juanita_wa', name: 'Juanita', state: 'WA' },
            { id: ROO, slug: 'roosevelt_wa', name: 'Roosevelt', state: 'WA' },
            { id: ORT, slug: 'mountain_view_or', name: 'Mountain View', state: 'OR' }],
    aliases: [], divisions: [{ team_id: SNO, division_id: 'wa_4a' }, { team_id: JUA, division_id: 'wa_4a' }],
    games: [], conflicts: [], gsr: [], unresolved: [], log: [], nextGame: 500, nextTeam: 100, failOn: null,
  };
  const pad = s => s;
  const c = {
    db,
    beginTransaction: async () => { db.log.push('BEGIN'); db.snapshot = JSON.stringify([db.games, db.conflicts, db.gsr, db.teams, db.unresolved]); },
    commit: async () => { db.log.push('COMMIT'); delete db.snapshot; },
    rollback: async () => { db.log.push('ROLLBACK'); if (db.snapshot) [db.games, db.conflicts, db.gsr, db.teams, db.unresolved] = JSON.parse(db.snapshot); },
    execute: async (sql, p = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (db.failOn && s.includes(db.failOn)) throw new Error('injected failure: ' + db.failOn);
      if (/^SELECT source, priority/.test(s)) return [[...PRIO].map(([source, priority]) => ({ source, priority }))];
      if (/^SELECT id, slug, name, state FROM teams/.test(s)) return [db.teams];
      if (/^SELECT team_id, state, alias_normalized/.test(s)) return [db.aliases];
      if (/FROM team_seasons/.test(s)) return [db.divisions];
      if (/^SELECT id, canonical_source/.test(s)) {
        const [season, date, lo, hi] = p;
        const g = db.games.find(x => x.season === season && x.game_date === date &&
          Math.min(x.home_team_id, x.away_team_id) === lo && Math.max(x.home_team_id, x.away_team_id) === hi);
        return [[g ? { ...g, dt: g.game_datetime } : undefined].filter(Boolean)];
      }
      if (/^SELECT game_type, is_conference/.test(s)) { const g = db.games.find(x => x.id === p[0]); return [[g]]; }
      if (/^INSERT INTO games/.test(s)) {
        const cols = s.match(/\(season, game_date, (.*?), canonical_source/)[1].split(', ');
        const row = { id: db.nextGame++, season: p[0], game_date: p[1], canonical_source: p[p.length - 1] };
        cols.forEach((k, i) => { row[k] = p[2 + i]; });
        const dup = db.games.find(x => x.season === row.season && x.game_date === row.game_date &&
          Math.min(x.home_team_id, x.away_team_id) === Math.min(row.home_team_id, row.away_team_id) &&
          Math.max(x.home_team_id, x.away_team_id) === Math.max(row.home_team_id, row.away_team_id));
        if (dup) throw new Error('Duplicate entry for key uq_game');
        db.games.push(row); return [{ insertId: row.id, affectedRows: 1 }];
      }
      if (/^UPDATE games SET/.test(s)) {
        const cols = s.match(/SET (.*), source_updated_at/)[1].split(', ').map(x => x.split(' = ')[0]);
        const g = db.games.find(x => x.id === p[p.length - 1]);
        if (!g) return [{ affectedRows: 0 }];
        cols.forEach((k, i) => { g[k] = p[i]; }); return [{ affectedRows: 1 }];
      }
      if (/^INSERT INTO source_conflicts/.test(s)) {
        const resolved = /resolved_at, resolution/.test(s);
        const [game_id, field] = p;
        const r = resolved ? { game_id, field, owner_source: p[1 + 1 - 1] && p[1], owner_value: p[2], other_source: p[3], other_value: p[4], resolved_at: 'now', resolution: p[5] }
                           : { game_id, field, owner_source: p[2], owner_value: p[3], other_source: p[4], other_value: p[5], resolved_at: null };
        if (resolved) { r.field = 'home_away_orientation'; r.owner_source = p[1]; }
        const i = db.conflicts.findIndex(x => x.game_id === r.game_id && x.field === r.field && x.other_source === r.other_source);
        if (i >= 0) db.conflicts[i] = { ...db.conflicts[i], owner_value: r.owner_value, other_value: r.other_value, ...(resolved ? { resolved_at: 'now', resolution: r.resolution } : {}) };
        else db.conflicts.push(r);
        return [{ affectedRows: 1 }];
      }
      if (/^UPDATE source_conflicts/.test(s)) {
        let n = 0; for (const x of db.conflicts) if (x.game_id === p[1] && x.owner_source === p[2] && !x.resolved_at) { x.resolved_at = 'now'; x.resolution = p[0]; n++; }
        return [{ affectedRows: n }];
      }
      if (/^INSERT INTO game_source_records/.test(s)) {
        const i = db.gsr.findIndex(x => x.game_id === p[0] && x.source === p[1]);
        const r = { game_id: p[0], source: p[1], dt: p[3], home: p[4], away: p[5] };
        if (i >= 0) db.gsr[i] = r; else db.gsr.push(r); return [{ affectedRows: 1 }];
      }
      if (/^INSERT INTO teams/.test(s)) { const id = db.nextTeam++; db.teams.push({ id, slug: p[0], name: p[1], state: p[2] }); return [{ insertId: id }]; }
      if (/^INSERT IGNORE INTO team_aliases/.test(s)) return [{ affectedRows: 1 }];
      if (/^INSERT INTO unresolved_aliases/.test(s)) { db.unresolved.push(p[0]); return [{ affectedRows: 1 }]; }
      throw new Error('fake db: unhandled SQL: ' + s.slice(0, 80));
    },
  };
  return c;
}
const lnRow = o => ({ id: 400, season: 2027, game_date: '2027-04-01', canonical_source: 'laxnumbers',
  home_team_id: SNO, away_team_id: JUA, home_score: 14, away_score: 7, is_overtime: 0, is_forfeit: 0,
  status: 'completed', game_datetime: '2027-04-01 19:00:00', game_type: 'non_league', is_conference: 0,
  is_scrimmage: 0, location: null, status_note: null, ...o });
const payload = games => ({ members: [{ name: 'Snohomish', slug: 'snohomish_wa' }, { name: 'Juanita', slug: 'juanita_wa' }, { name: 'Roosevelt', slug: 'roosevelt_wa' }],
  tagged: [{ name: 'Mountain View', state: 'OR', raw: 'Mountain View (OR)' }, { name: 'Dallas Jesuit', state: 'TX', raw: 'Dallas Jesuit (TX)' }], games });
const G = o => ({ date: '2027-04-01', datetime: '2027-04-01 19:00:00', home: 'Juanita', away: 'Snohomish',
  home_score: 7, away_score: 14, location: 'Juanita HS', type: 'Normal', notation: null, ...o });

(async () => {
  console.log('\n1. decideWhsbla(): the write rule');
  const inc = (o = {}) => ({ ...incoming(G(), JUA, SNO), ...o });
  let d = decideWhsbla(inc(), null, PRIO);
  check('no row → insert, every WHSBLA column', d.action === 'insert' && d.set.home_team_id === JUA && d.set.game_datetime === '2027-04-01 19:00:00');
  const ours = { ...lnRow({ canonical_source: 'whsbla', home_team_id: JUA, away_team_id: SNO, home_score: 7, away_score: 14, game_type: 'league', is_conference: 1, location: 'Juanita HS' }) };
  ours.dt = ours.game_datetime;
  d = decideWhsbla(inc(), ours, PRIO);
  check('ours, identical → nothing', d.action === 'none', J(d.set));
  d = decideWhsbla(inc({ homeScore: 8 }), ours, PRIO);
  check('ours, a score changed → update that field only', d.action === 'update' && J(d.set) === '{"home_score":8}', J(d.set));
  d = decideWhsbla(inc({ dt: null }), ours, PRIO);
  check('ours, export has no time → keep the stored time', d.action === 'none', J(d.set));

  const lnA = { ...lnRow({ home_team_id: JUA, away_team_id: SNO, home_score: 7, away_score: 14 }) }; lnA.dt = lnA.game_datetime;
  d = decideWhsbla(inc(), lnA, PRIO);
  check('fixture A (LaxNumbers row, same home) → takeover, not flipped', d.action === 'takeover' && !d.flipped && d.previousOwner === 'laxnumbers');
  const lnB = lnRow(); lnB.dt = lnB.game_datetime;
  d = decideWhsbla(inc(), lnB, PRIO);
  check('fixture B (LaxNumbers row, home reversed) → takeover sets Juanita home, 7–14', d.action === 'takeover' && d.flipped &&
    d.set.home_team_id === JUA && d.set.away_team_id === SNO && d.set.home_score === 7 && d.set.away_score === 14, J(d.set));

  const oh = lnRow({ canonical_source: 'ohsla' }); oh.dt = oh.game_datetime;
  d = decideWhsbla(inc(), oh, PRIO);
  check('higher owner, home reversed → one orientation conflict, no false score conflicts', d.action === 'defer' &&
    J(d.conflicts.map(x => x.field)) === '["home_away_orientation"]', J(d.conflicts));
  d = decideWhsbla(inc({ dt: '2027-04-01 18:00:00' }), oh, PRIO);
  check('higher owner, different kickoff → a game_datetime conflict in wall clock', d.conflicts.some(x => x.field === 'game_datetime' &&
    x.owner_value === '2027-04-01T19:00:00' && x.other_value === '2027-04-01T18:00:00'), J(d.conflicts));

  console.log('\n2. incoming(): notes and flags');
  let i = incoming(G({ notation: 'Forfeit' }), 1, 2);
  check('Forfeit → is_forfeit, no note', i.isForfeit && i.statusNote === null);
  i = incoming(G({ notation: 'Overtime' }), 1, 2);
  check('Overtime → is_overtime, no note', i.isOvertime && i.statusNote === null);
  i = incoming(G({ notation: 'One Referee' }), 1, 2);
  check('officiating note kept as plain text, no "note=" prefix', i.statusNote === 'One Referee');
  i = incoming(G({ home_score: null, away_score: null, type: 'NL' }), 1, 2);
  check('no scores → scheduled, NL → non_league', i.status === 'scheduled' && i.gameType === 'non_league' && !i.isConference);
  let threw = null; try { incoming(G({ datetime: '2027-04-01T19:00:00Z' }), 1, 2); } catch (e) { threw = e.message; }
  check('a time that is not Pacific wall clock is refused', /wall clock/.test(threw || ''));

  console.log('\n3. a committing run: fixture B taken over by row id, in one transaction');
  let c = fakeDb();
  c.db.games.push(lnRow());
  c.db.conflicts.push({ game_id: 400, field: 'is_overtime', owner_source: 'laxnumbers', owner_value: '0', other_source: 'whsbla', other_value: '1', resolved_at: null });
  let R = await importWhsblaGames({ c, commit: true, season: 2027, payload: payload([G(), G({ home: 'Roosevelt', away: 'Snohomish', date: '2027-03-17', datetime: '2027-03-17 19:00:00' })]) });
  const b = c.db.games.filter(g => g.game_date === '2027-04-01');
  check('fixture B ends as ONE row', b.length === 1, J(b));
  check('…owned by whsbla, Juanita at home, 7–14, same row id', b[0].id === 400 && b[0].canonical_source === 'whsbla' &&
    b[0].home_team_id === JUA && b[0].home_score === 7 && b[0].away_score === 14, J(b[0]));
  check('…the flip is on record, resolved', c.db.conflicts.some(x => x.game_id === 400 && x.field === 'home_away_orientation' && x.resolved_at));
  check('…LaxNumbers-owned conflicts on it are closed', c.db.conflicts.filter(x => x.owner_source === 'laxnumbers').every(x => x.resolved_at) && R.conflictsSuperseded === 1, J(c.db.conflicts));
  check('the other game is inserted', R.inserted === 1 && R.takenOver === 1 && R.flippedOnTakeover === 1, J(R));
  check('one BEGIN … COMMIT', J(c.db.log) === '["BEGIN","COMMIT"]', J(c.db.log));
  check('provenance for both games', c.db.gsr.length === 2);
  R = await importWhsblaGames({ c, commit: true, season: 2027, payload: payload([G(), G({ home: 'Roosevelt', away: 'Snohomish', date: '2027-03-17', datetime: '2027-03-17 19:00:00' })]) });
  check('a second identical run changes nothing', R.inserted === 0 && R.takenOver === 0 && R.updated === 0 && R.unchanged === 2, J(R));

  console.log('\n4. an Oregon-owned game: compared, never written');
  c = fakeDb();
  c.db.games.push(lnRow({ id: 401, canonical_source: 'ohsla', home_team_id: ORT, away_team_id: SNO, home_score: 9, away_score: 5 }));
  R = await importWhsblaGames({ c, commit: true, season: 2027, payload: payload([G({ home: 'Snohomish', away: 'Mountain View (OR)', home_score: 5, away_score: 9 })]) });
  check('row untouched, one orientation conflict', c.db.games[0].canonical_source === 'ohsla' && c.db.games[0].home_team_id === ORT &&
    R.deferred === 1 && R.conflicts === 1, J(R));

  console.log('\n5. nothing is written when the run is refused or fails');
  c = fakeDb();
  const po = [G({ type: 'Playoff', date: '2027-05-20' }), G({ type: 'Playoff', date: '2027-05-23', home: 'Roosevelt' })];
  threw = null; try { await importWhsblaGames({ c, commit: true, season: 2027, payload: payload(po) }); } catch (e) { threw = e.message; }
  check('a playoff team with no division → refused before BEGIN', /refusing to commit/.test(threw || '') && c.db.log.length === 0 && !c.db.games.length, threw);
  c = fakeDb(); c.db.games.push(lnRow()); c.db.failOn = 'INSERT INTO game_source_records';
  threw = null; try { await importWhsblaGames({ c, commit: true, season: 2027, payload: payload([G()]) }); } catch (e) { threw = e.message; }
  check('a failure mid-write → ROLLBACK, the takeover undone', /injected/.test(threw || '') && J(c.db.log) === '["BEGIN","ROLLBACK"]' &&
    c.db.games[0].canonical_source === 'laxnumbers' && c.db.games[0].home_team_id === SNO, J(c.db.games[0]));
  c = fakeDb(); c.db.games.push(lnRow());
  R = await importWhsblaGames({ c, commit: false, season: 2027, payload: payload([G(), G({ home: 'Dallas Jesuit (TX)', date: '2027-03-01', datetime: null })]) });
  check('a dry run: no transaction, no writes, but the counts', c.db.log.length === 0 && c.db.games.length === 1 && c.db.teams.length === 4 &&
    R.takenOver === 1 && R.inserted === 1 && R.placeholdersCreated.length === 1, J(R));
  threw = null; try { await importWhsblaGames({ c, commit: false, season: undefined, payload: payload([]) }); } catch (e) { threw = e.message; }
  check('no season → refused, never a silent default', /season must be a year/.test(threw || ''));

  console.log('\n5b. kickoff times are read on the venue (home team) clock');
  c = fakeDb();
  R = await importWhsblaGames({ c, commit: true, season: 2027, payload: payload([
    G({ date: '2027-04-08', datetime: '2027-04-08 19:00:00', home: 'Dallas Jesuit (TX)', away: 'Snohomish' }),
    G({ date: '2027-04-09', datetime: '2027-04-09 19:00:00' }),
    G({ date: '2027-04-10', datetime: '2027-04-10 03:33:00', home: 'Roosevelt' }),
  ]) });
  const at = d => c.db.games.find(g => g.game_date === d)?.game_datetime ?? null;
  check('7:00 PM at a Texas school → stored as 5:00 PM Pacific', at('2027-04-08') === '2027-04-08 17:00:00', at('2027-04-08'));
  check('7:00 PM at a Washington school → unchanged', at('2027-04-09') === '2027-04-09 19:00:00', at('2027-04-09'));
  check('the 3:33 placeholder → no time, not 3:33 AM', at('2027-04-10') === null, at('2027-04-10'));
  check('the run counts all three', R.times.converted === 1 && R.times.asListed === 1 && R.times.placeholder === 1 && !R.times.dropped.length, J(R.times));

  console.log('\n6. playoff structure');
  const div = n => ({ A: 'wa_4a', B: 'wa_4a', C: 'wa_4a', D: 'wa_4a' }[n] || null);
  const P = (date, home, away, done = true) => ({ type: 'Playoff', date, home, away, home_score: done ? 5 : null, away_score: done ? 3 : null });
  let p = checkPlayoffs([P('05-16', 'A', 'B'), P('05-16', 'C', 'D'), P('05-23', 'A', 'C')], div);
  check('4 teams, 3 games, 1 final → OK', p.complete && !p.failures.length, J(p.failures));
  p = checkPlayoffs([P('05-16', 'A', 'B'), P('05-16', 'C', 'D')], div);
  check('complete but no single final → FAIL', p.failures.some(f => /finals/.test(f)), J(p.failures));
  p = checkPlayoffs([P('05-16', 'A', 'B'), P('05-16', 'C', 'D'), P('05-23', 'A', 'C', false)], div);
  check('mid-playoffs (final not played) → OK', !p.complete && !p.failures.length, J(p.failures));

  // The 2026 bug, for the record: the stored wall clock round-tripped through Date.
  const old = new Date(new Date(2027, 3, 1, 19, 0, 0)).toISOString().slice(0, 19);
  // stderr, so it does not count against the identical-output check: it differs by design.
  console.error(`   (the 2026 importer reads a stored 7:00pm under TZ=${process.env.TZ} as ${old}${old === '2027-04-01T19:00:00' ? '' : ' ← wrong'})`);

  console.log(failures ? `\nFAIL — ${failures} check(s)` : '\nPASS — all checks');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
