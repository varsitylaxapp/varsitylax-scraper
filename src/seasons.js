/**
 * Which seasons each state has data for: `/states` → `seasons`, newest first.
 *
 * A season counts once the state has a game in it, or a rankings snapshot where someone
 * has played. A preseason snapshot (all 0-0, see unplayed-rankings.js) does not count.
 *
 * `/states` IS THE REQUEST THE APP WAITS FOR AT LAUNCH, and until this field it never
 * touched the database. So this never makes it slow and never makes it fail: answers come
 * from memory, an old answer is refreshed in the background, and only the first request
 * after boot waits, for at most COLD_WAIT_MS. Returns null when there is nothing to say
 * yet, and the caller omits the field.
 */
const MAX_AGE_MS = 10 * 60 * 1000;
const COLD_WAIT_MS = 300;

const SQL = `
  SELECT t.state AS state, g.season AS season
    FROM games g JOIN teams t ON t.id = g.home_team_id
   WHERE g.status <> 'stale' AND t.state IS NOT NULL
  UNION
  SELECT t.state, g.season
    FROM games g JOIN teams t ON t.id = g.away_team_id
   WHERE g.status <> 'stale' AND t.state IS NOT NULL
  UNION
  SELECT rs.state, rs.season
    FROM rankings_snapshots rs
   WHERE EXISTS (SELECT 1 FROM ranking_entries re
                  WHERE re.snapshot_id = rs.id AND re.record_wins + re.record_losses > 0)`;

function createSeasons(db, { now = Date.now, coldWaitMs = COLD_WAIT_MS } = {}) {
  let cached = null;      // Map: state → [2027, 2026]
  let loadedAt = 0;
  let inFlight = null;

  function refresh() {
    inFlight ??= (async () => {
      try {
        const [rows] = await db.execute(SQL);
        const next = new Map();
        for (const { state, season } of rows) {
          if (!next.has(state)) next.set(state, []);
          next.get(state).push(season);
        }
        for (const list of next.values()) list.sort((a, b) => b - a);
        cached = next;
        loadedAt = now();
      } catch (err) {
        // Keep the last good answer. The next request tries again.
        console.error('[api-v2] seasons lookup failed:', err.message);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return async function seasonsByState() {
    if (cached && now() - loadedAt < MAX_AGE_MS) return cached;
    const pending = refresh();
    if (!cached) {
      let timer;
      await Promise.race([pending, new Promise(r => { timer = setTimeout(r, coldWaitMs); })]);
      clearTimeout(timer);
    }
    return cached;
  };
}

module.exports = { createSeasons };
