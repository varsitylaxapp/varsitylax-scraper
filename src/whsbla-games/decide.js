/**
 * What the WHSBLA game import does with one game. Pure: no database, no clock, no Date.
 *
 * THE WRITE RULE (plan 2026-12-19, backlog "WHSBLA takeover of LaxNumbers rows"):
 *   - no row yet                       → INSERT as whsbla.
 *   - row owned by whsbla              → UPDATE the fields that differ, home/away included
 *                                        (WHSBLA correcting its own record).
 *   - row owned by a LOWER source      → TAKEOVER BY ROW ID: every WHSBLA field, home and
 *     (laxnumbers 50 < whsbla 90)        away included, and canonical_source. The old
 *                                        INSERT … ON DUPLICATE KEY path inserted a duplicate
 *                                        (prod key) or kept the wrong orientation with
 *                                        WHSBLA's scores (section-i key): fixture B.
 *   - row owned by a HIGHER or equal   → nothing written to the row. Each disagreement goes
 *     source (OHSLA owns Oregon)         to source_conflicts, compared in the OWNER's
 *                                        orientation, so a flipped game logs one orientation
 *                                        conflict, not two false score conflicts.
 *
 * TIMES ARE STRINGS. `inc.dt` and `existing.dt` are Pacific wall clock "YYYY-MM-DD HH:MM:SS"
 * (findExisting selects DATE_FORMAT). The 2026 importer turned the stored value into a Date
 * and called toISOString(), which is only right when the process runs in UTC.
 *
 *   inc  { homeId, awayId, homeScore, awayScore, isOvertime, isForfeit, isScrimmage,
 *          isConference, gameType, location, statusNote, status, dt }
 *   existing  findExisting()'s row (plus game_type, is_conference, is_scrimmage, location,
 *             status_note when present), or null
 *   prio  Map source → priority
 */
const SOURCE = 'whsbla';

const num = v => (v === null || v === undefined ? null : Number(v));
const b = v => (v ? 1 : 0);

/** The full set of columns WHSBLA owns on a row it owns. */
function fullSet(inc) {
  return {
    home_team_id: inc.homeId, away_team_id: inc.awayId,
    home_score: inc.homeScore, away_score: inc.awayScore,
    is_overtime: b(inc.isOvertime), is_forfeit: b(inc.isForfeit),
    is_scrimmage: b(inc.isScrimmage), is_conference: b(inc.isConference),
    game_type: inc.gameType, location: inc.location ?? null,
    status: inc.status, status_note: inc.statusNote ?? null,
    game_datetime: inc.dt ?? null,
  };
}

// Stored values come back from MySQL as numbers/strings; compare them as the set would write them.
const same = (k, stored, wanted) => {
  if (stored === undefined) return false;                // column not selected: write it
  if (wanted === null || stored === null) return stored === wanted;
  return typeof wanted === 'number' ? num(stored) === wanted : String(stored) === String(wanted);
};

function decideWhsbla(inc, existing, prio) {
  const none = { action: 'none', set: {}, conflicts: [], flipped: false, previousOwner: null };
  if (!existing) return { ...none, action: 'insert', set: fullSet(inc) };

  const owner = existing.canonical_source ?? null;
  const mine = prio.get(SOURCE) ?? 0;
  const theirs = owner ? (prio.get(owner) ?? 0) : -1;
  const flipped = num(existing.home_team_id) !== inc.homeId;

  if (owner === SOURCE) {
    const set = {};
    for (const [k, v] of Object.entries(fullSet(inc))) {
      // An export with no time does not erase a stored one.
      if (k === 'game_datetime' && v === null) continue;
      if (!same(k, existing[k === 'game_datetime' ? 'dt' : k], v)) set[k] = v;
    }
    return { ...none, action: Object.keys(set).length ? 'update' : 'none', set, flipped };
  }

  if (theirs < mine) {
    const set = fullSet(inc);
    if (set.game_datetime === null && existing.dt) delete set.game_datetime;  // keep a known time
    return { ...none, action: 'takeover', set, flipped, previousOwner: owner };
  }

  // Higher (or equal) priority owner: compare in its orientation, write nothing to the row.
  const conflicts = [];
  const conflict = (field, ov, mv) => conflicts.push({ field, owner, owner_value: String(ov), other_value: String(mv) });
  if (flipped) conflict('home_away_orientation', `home_team_id=${existing.home_team_id}`, `home_team_id=${inc.homeId}`);
  const h = flipped ? inc.awayScore : inc.homeScore;
  const a = flipped ? inc.homeScore : inc.awayScore;
  if (inc.status === 'completed') {
    if (existing.home_score !== null && num(existing.home_score) !== h) conflict('home_score', existing.home_score, h);
    if (existing.away_score !== null && num(existing.away_score) !== a) conflict('away_score', existing.away_score, a);
    if (num(existing.is_overtime) !== b(inc.isOvertime)) conflict('is_overtime', existing.is_overtime, b(inc.isOvertime));
    if (num(existing.is_forfeit) !== b(inc.isForfeit)) conflict('is_forfeit', existing.is_forfeit, b(inc.isForfeit));
  }
  if (inc.dt && existing.dt && existing.dt !== inc.dt) {
    conflict('game_datetime', existing.dt.replace(' ', 'T'), inc.dt.replace(' ', 'T'));
  }
  return { ...none, action: 'defer', conflicts, flipped };
}

/** One export row → the incoming shape. Overtime and forfeit are columns, never notes. */
const GTYPE = { Normal: 'league', NL: 'non_league', Playoff: 'playoff', Exhibition: 'exhibition', Practice: 'practice' };
function incoming(g, homeId, awayId) {
  const scored = Number.isInteger(g.home_score) && Number.isInteger(g.away_score);
  const n = g.notation ? String(g.notation).trim() : null;
  const isOvertime = !!(n && /overtime/i.test(n));
  const isForfeit = !!(n && /forfeit/i.test(n));
  if (g.datetime != null && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(g.datetime)) {
    throw new Error(`whsbla: datetime must be "YYYY-MM-DD HH:MM:SS" Pacific wall clock, got ${JSON.stringify(g.datetime)}`);
  }
  return {
    homeId, awayId,
    homeScore: scored ? g.home_score : null, awayScore: scored ? g.away_score : null,
    status: scored ? 'completed' : 'scheduled',
    isOvertime, isForfeit,
    isScrimmage: g.type === 'Exhibition' || g.type === 'Practice',
    isConference: (g.type || 'Normal') === 'Normal',
    gameType: GTYPE[g.type || 'Normal'] || 'non_league',
    location: g.location ?? null,
    statusNote: n && !isOvertime && !isForfeit ? n.slice(0, 256) : null,
    dt: g.datetime ?? null,
  };
}

module.exports = { decideWhsbla, incoming, fullSet, SOURCE, GTYPE };
