/**
 * The WHSBLA game import for any season (plan docs/plans-2026-12-19-whsbla-2027-importer.md).
 * Replaces the 2026 one-off scripts/import-whsbla.js for games. Rosters and divisions are
 * NOT this script's job: Washington is roster-locked, and a season's divisions come from
 * team_seasons (seeded by import-whsbla-2027.js / the final classification list).
 *
 * ONE TRANSACTION. Every name is resolved and the playoff structure is checked BEFORE the
 * first write. On commit, all writes happen inside one transaction on `c`; any error rolls
 * the whole run back. A dry run opens no transaction and writes nothing; it reports what a
 * commit would do (placeholder teams it would create get provisional negative ids).
 *
 * GAME ACCEPTANCE (ruling 2026-07-28, unchanged): a game is accepted when at least one side
 * is a WHSBLA member or a team of a launched, curated state (Oregon).
 */
const { normalizeAlias } = require('../normalize');
const { findExisting } = require('../laxnumbers-games/apply');
const { decideWhsbla, incoming, SOURCE } = require('./decide');
const { toPacific, teamZone, loadOverrides, PACIFIC } = require('../laxnumbers-games/time');

// WHSBLA's export lists kickoff on the VENUE's clock, not Pacific (2026: Bellevue, Mount
// Si, Eastlake and others at Texas and Tennessee schools matched LaxNumbers only once read
// in the host's zone). The DB stores Pacific wall clock, so a time is read in the HOME
// team's zone, the same rule as the LaxNumbers import (src/time-zones.js), and converted.
//
// 03:33 is not a time: it is the export's placeholder for "time not set" (5 games in 2026,
// all at Seattle Prep and Skyline). It is imported as no time rather than as 3:33 AM.
const PLACEHOLDER_TIMES = new Set(['03:33']);

const ROSTER_LOCKED = new Set(['OR', 'WA']);
const LAUNCHED = new Set(['OR']);
const SETTABLE = new Set(['home_team_id', 'away_team_id', 'home_score', 'away_score', 'is_overtime',
  'is_forfeit', 'is_scrimmage', 'is_conference', 'game_type', 'location', 'status', 'status_note',
  'game_datetime']);

const loose = s => String(s || '').toLowerCase().trim()
  .replace(/\b(high school|hs|high)\b/g, '')
  .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

function checkSeason(season) {
  if (!Number.isInteger(season) || season < 2000 || season > 2100) {
    throw new Error(`importWhsblaGames: season must be a year in 2000–2100, got ${JSON.stringify(season)}`);
  }
}

/**
 * Playoff structure, checked before any write. Always: no cross-division game, no playoff
 * team without a division. When every playoff game has a result (the season is over):
 * each bracket is a single-elimination tree (n teams, n-1 games) with exactly one final on
 * the last playoff date. Mid-playoffs, a bracket may only have FEWER than n-1 games.
 */
function checkPlayoffs(games, divOf) {
  const po = games.filter(g => g.type === 'Playoff');
  const out = { total: po.length, complete: false, failures: [], brackets: {} };
  if (!po.length) return out;
  out.complete = po.every(g => Number.isInteger(g.home_score) && Number.isInteger(g.away_score));
  const lastDate = po.map(g => g.date).sort().pop();
  const buckets = {};
  for (const g of po) {
    const dh = divOf(g.home), da = divOf(g.away);
    if (!dh || !da) { out.failures.push(`no ${season2026Hint(dh, da)} division: ${g.date} ${g.away} @ ${g.home}`); continue; }
    if (dh !== da) { out.failures.push(`cross-division: ${g.date} ${g.away} (${da}) @ ${g.home} (${dh})`); continue; }
    (buckets[dh] = buckets[dh] || []).push(g);
  }
  for (const [div, gs] of Object.entries(buckets)) {
    const teams = new Set(gs.flatMap(g => [g.home, g.away])).size;
    const finals = gs.filter(g => g.date === lastDate).length;
    out.brackets[div] = { games: gs.length, teams, finals };
    if (out.complete) {
      if (gs.length !== teams - 1) out.failures.push(`${div}: ${teams} teams but ${gs.length} games (expected ${teams - 1})`);
      if (finals !== 1) out.failures.push(`${div}: ${finals} finals on ${lastDate} (expected 1)`);
    } else if (gs.length > teams - 1) {
      out.failures.push(`${div}: ${teams} teams but ${gs.length} games (more than ${teams - 1})`);
    }
  }
  return out;
}
const season2026Hint = (dh, da) => (!dh && !da ? 'home or away' : !dh ? 'home' : 'away');

/**
 * importWhsblaGames({ c, commit, season, payload, decisions })
 *   payload    scripts/whsbla-extract.py output: { members, tagged, games }
 *   decisions  alias-decisions.json `decisions` (human-approved name → slug rulings)
 * Returns the report. Throws (after rolling back) on any failure.
 */
async function importWhsblaGames({ c, commit, season, payload, decisions = [] }) {
  checkSeason(season);
  if (!payload || !Array.isArray(payload.games) || !Array.isArray(payload.members)) {
    throw new Error('importWhsblaGames: payload needs members[] and games[] (scripts/whsbla-extract.py output)');
  }
  const R = { season, commit, members: payload.members.length, games: payload.games.length,
    inserted: 0, updated: 0, takenOver: 0, flippedOnTakeover: 0, unchanged: 0, deferred: 0,
    conflicts: 0, conflictsSuperseded: 0, provenance: 0, placeholdersCreated: [],
    unresolved: [], rejectedOutOfScope: [], sameDayDuplicates: [], playoffs: null,
    times: { asListed: 0, converted: 0, placeholder: 0, dropped: [] } };

  // ── reads ────────────────────────────────────────────────────────────────
  const [prioRows] = await c.execute('SELECT source, priority FROM game_source_priority');
  const prio = new Map(prioRows.map(r => [r.source, Number(r.priority)]));
  if (!prio.has(SOURCE)) throw new Error(`game_source_priority has no row for ${SOURCE}`);
  const [teams] = await c.execute('SELECT id, slug, name, state FROM teams');
  const [aliases] = await c.execute('SELECT team_id, state, alias_normalized FROM team_aliases');
  const [divRows] = await c.execute(
    `SELECT ts.team_id, ts.division_id FROM team_seasons ts JOIN teams t ON t.id = ts.team_id
      WHERE ts.season = ? AND t.state = 'WA' AND ts.division_id IS NOT NULL`, [season]);

  const bySlug = new Map(teams.map(t => [t.slug, t]));
  const byId = new Map(teams.map(t => [t.id, t]));
  const exact = new Map(), lax = new Map();
  for (const a of aliases) { exact.set(`${a.state}|${a.alias_normalized}`, a.team_id); lax.set(`${a.state}|${loose(a.alias_normalized)}`, a.team_id); }
  for (const t of teams) for (const v of [t.name, t.slug]) {
    exact.set(`${t.state}|${normalizeAlias(v)}`, t.id); lax.set(`${t.state}|${loose(v)}`, t.id);
  }
  const resolve = (state, name) => exact.get(`${state}|${normalizeAlias(name)}`) ?? lax.get(`${state}|${loose(name)}`) ?? null;
  const decided = new Map(decisions.map(d => [d.alias, d]));
  const ruled = name => { const d = decided.get(name); return d ? bySlug.get(d.resolves_to_slug)?.id ?? null : null; };

  // ── names → ids (nothing written yet) ──────────────────────────────────────
  const idOf = new Map();
  for (const m of payload.members) {
    const id = ruled(m.name) ?? resolve('WA', m.name) ?? bySlug.get(m.slug)?.id ?? null;
    if (id) idOf.set(m.name, id); else R.unresolved.push({ name: m.name, state: 'WA', why: 'member not on the roster (WA is roster-locked)' });
  }
  const toCreate = [];
  let fakeId = -1;
  for (const t of payload.tagged || []) {
    const id = ruled(t.raw) ?? ruled(t.name) ?? resolve(t.state, t.raw) ?? resolve(t.state, t.name);
    if (id) { idOf.set(t.raw, id); continue; }
    if (ROSTER_LOCKED.has(t.state)) { R.unresolved.push({ name: t.raw, state: t.state, why: `roster-locked state ${t.state}; needs an alias-decisions.json ruling` }); continue; }
    toCreate.push(t); idOf.set(t.raw, fakeId--);           // provisional until the write phase
  }
  const overrides = loadOverrides();
  const homeTeamOf = n => {
    const id = idOf.get(n);
    if (id > 0) return byId.get(id);
    const t = (payload.tagged || []).find(x => x.raw === n);
    return t ? { slug: t.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_' + t.state.toLowerCase(), state: t.state } : null;
  };
  // The export's venue-clock time → Pacific wall clock, or null (counted in R.times).
  const pacificTime = g => {
    if (g.datetime == null) return null;
    const [date, clock] = g.datetime.split(' '), hhmm = clock.slice(0, 5);
    if (PLACEHOLDER_TIMES.has(hhmm)) { R.times.placeholder++; return null; }
    const zone = teamZone(homeTeamOf(g.home), overrides);
    const r = toPacific(date, hhmm, zone);
    if (!r.value) { R.times.dropped.push(`${g.date} ${g.away} @ ${g.home}: ${r.why}`); return null; }
    if (r.value === g.datetime) R.times.asListed++;
    else { R.times.converted++; if (zone === PACIFIC) throw new Error(`whsbla: Pacific time changed in conversion: ${g.datetime}`); }
    return r.value;
  };
  const stateOf = n => { const id = idOf.get(n); return id > 0 ? byId.get(id)?.state : (payload.tagged || []).find(t => t.raw === n)?.state; };

  // ── playoff structure, before any write ──────────────────────────────────
  const divById = new Map(divRows.map(r => [r.team_id, r.division_id]));
  R.playoffs = checkPlayoffs(payload.games, n => divById.get(idOf.get(n)) ?? null);

  // ── the games to write ───────────────────────────────────────────────────
  const members = new Set(payload.members.map(m => m.name));
  const plan = [], seen = new Set();
  for (const g of payload.games) {
    if (!members.has(g.home) && !members.has(g.away) && !LAUNCHED.has(stateOf(g.home)) && !LAUNCHED.has(stateOf(g.away))) {
      R.rejectedOutOfScope.push(`${g.date} ${g.away} @ ${g.home}`); continue;
    }
    if (!idOf.has(g.home) || !idOf.has(g.away)) continue;    // its name is in R.unresolved
    const key = [g.date, ...[g.home, g.away].sort()].join('|');
    if (seen.has(key)) { R.sameDayDuplicates.push(key); continue; }
    seen.add(key);
    incoming(g, 0, 0);                                         // validates the time format now
    plan.push({ ...g, datetime: pacificTime(g) });
  }

  const blocking = [...R.playoffs.failures, ...R.sameDayDuplicates.map(k => `same-day duplicate ${k}`)];
  if (commit && blocking.length) {
    throw new Error(`importWhsblaGames: refusing to commit, nothing written:\n  ${blocking.join('\n  ')}`);
  }

  // ── writes ───────────────────────────────────────────────────────────────
  if (commit) await c.beginTransaction();
  try {
    for (const t of toCreate) {
      const slug = t.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') + '_' + t.state.toLowerCase();
      if (commit) {
        const [r] = await c.execute(
          `INSERT INTO teams (slug, name, state) VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE name = VALUES(name), id = LAST_INSERT_ID(id)`, [slug, t.name, t.state]);
        for (const a of new Set([t.name, t.raw])) {
          await c.execute(`INSERT IGNORE INTO team_aliases (team_id, state, alias, source) VALUES (?, ?, ?, ?)`,
            [r.insertId, t.state, a, `whsbla-${season}`]);
        }
        idOf.set(t.raw, r.insertId);
      }
      R.placeholdersCreated.push({ raw: t.raw, state: t.state, slug });
    }
    if (commit) {
      for (const u of R.unresolved) {
        await c.execute(
          `INSERT INTO unresolved_aliases (raw_name, source, state, context, occurrence_count)
           VALUES (?, ?, ?, ?, 1)
           ON DUPLICATE KEY UPDATE occurrence_count = occurrence_count + 1, context = VALUES(context)`,
          [u.name, SOURCE, u.state, u.why]);
      }
    }

    for (const g of plan) {
      const hid = idOf.get(g.home), aid = idOf.get(g.away);
      const inc = incoming(g, hid, aid);
      const [lo, hi] = hid <= aid ? [hid, aid] : [aid, hid];
      const existing = hid > 0 && aid > 0 ? await findExistingFull(c, season, g.date, lo, hi) : null;
      const d = decideWhsbla(inc, existing, prio);
      let gameId = existing?.id ?? null;

      if (d.action === 'insert') {
        R.inserted++;
        if (commit) gameId = await insertGame(c, season, g.date, d.set);
      } else if (d.action === 'update' || d.action === 'takeover') {
        if (d.action === 'update') R.updated++; else { R.takenOver++; if (d.flipped) R.flippedOnTakeover++; }
        if (commit) {
          await updateById(c, gameId, { ...d.set, ...(d.action === 'takeover' ? { canonical_source: SOURCE } : {}) });
          if (d.action === 'takeover') R.conflictsSuperseded += await supersede(c, gameId, d, existing);
        }
      } else if (d.action === 'defer') {
        R.deferred++; R.conflicts += d.conflicts.length;
        if (commit) await logConflicts(c, gameId, d.conflicts);
      } else R.unchanged++;

      if (commit) {
        await c.execute(
          `INSERT INTO game_source_records
             (game_id, source, source_game_date, source_game_datetime, home_team_raw, away_team_raw,
              home_score, away_score, is_overtime, is_conference, venue_name_raw, scraped_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
           ON DUPLICATE KEY UPDATE
             source_game_date = VALUES(source_game_date), source_game_datetime = VALUES(source_game_datetime),
             home_team_raw = VALUES(home_team_raw), away_team_raw = VALUES(away_team_raw),
             home_score = VALUES(home_score), away_score = VALUES(away_score),
             is_overtime = VALUES(is_overtime), is_conference = VALUES(is_conference),
             venue_name_raw = VALUES(venue_name_raw), scraped_at = NOW()`,
          [gameId, SOURCE, g.date, inc.dt, g.home, g.away, inc.homeScore, inc.awayScore,
           inc.isOvertime ? 1 : 0, inc.isConference ? 1 : 0, inc.location]);
      }
      R.provenance++;
    }
    if (commit) await c.commit();
  } catch (err) {
    if (commit) await c.rollback().catch(() => {});
    throw err;
  }
  return R;
}

/** findExisting plus the columns WHSBLA owns, all as plain values (times as strings). */
async function findExistingFull(c, season, date, lo, hi) {
  const row = await findExisting(c, season, date, lo, hi);
  if (!row) return null;
  const [[more]] = await c.execute(
    `SELECT game_type, is_conference, is_scrimmage, location, status_note FROM games WHERE id = ?`, [row.id]);
  return { ...row, ...(more || {}) };
}

async function insertGame(c, season, date, set) {
  const cols = Object.keys(set);
  const [r] = await c.execute(
    `INSERT INTO games (season, game_date, ${cols.join(', ')}, canonical_source, source_updated_at)
     VALUES (?, ?, ${cols.map(() => '?').join(', ')}, ?, NOW())`,
    [season, date, ...cols.map(k => set[k]), SOURCE]);
  return r.insertId;
}

/** Update by row id, whatever uq_game looks like. Exactly one row or it throws. */
async function updateById(c, id, set) {
  const cols = Object.keys(set);
  for (const k of cols) if (!SETTABLE.has(k) && k !== 'canonical_source') throw new Error(`updateById: refusing column ${k}`);
  const [r] = await c.execute(
    `UPDATE games SET ${cols.map(k => `${k} = ?`).join(', ')}, source_updated_at = NOW() WHERE id = ?`,
    [...cols.map(k => set[k]), id]);
  if (r.affectedRows !== 1) throw new Error(`updateById: game ${id} matched ${r.affectedRows} rows`);
}

/**
 * A takeover: record a home/away flip, and close the conflicts the previous owner held.
 * They describe ownership that no longer exists. Returns how many were closed.
 */
async function supersede(c, gameId, d, existing) {
  if (d.flipped) {
    await c.execute(
      `INSERT INTO source_conflicts (game_id, field, owner_source, owner_value, other_source, other_value, resolved_at, resolution)
       VALUES (?, 'home_away_orientation', ?, ?, ?, ?, NOW(), ?)
       ON DUPLICATE KEY UPDATE owner_value = VALUES(owner_value), other_value = VALUES(other_value),
         resolved_at = NOW(), resolution = VALUES(resolution), last_seen_at = NOW()`,
      [gameId, SOURCE, `home_team_id=${d.set.home_team_id}`, d.previousOwner,
       `home_team_id=${existing.home_team_id}`, `whsbla took over the row from ${d.previousOwner}; its orientation stands`]);
  }
  const [r] = await c.execute(
    `UPDATE source_conflicts SET resolved_at = NOW(), resolution = ?
      WHERE game_id = ? AND owner_source = ? AND resolved_at IS NULL`,
    [`superseded: whsbla took over the row from ${d.previousOwner}`, gameId, d.previousOwner]);
  return r.affectedRows || 0;
}

async function logConflicts(c, gameId, conflicts) {
  for (const x of conflicts) {
    await c.execute(
      `INSERT INTO source_conflicts (game_id, field, owner_source, owner_value, other_source, other_value)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE owner_value = VALUES(owner_value),
         other_value = VALUES(other_value), last_seen_at = NOW()`,
      [gameId, x.field, x.owner, x.owner_value, SOURCE, x.other_value]);
  }
}

module.exports = { importWhsblaGames, checkPlayoffs };
