/**
 * Places moved in the last week, per team. Up is positive: #5 → #3 is +2.
 *
 * Compared with the newest snapshot at least 7 days older than the one being served, not
 * with the previous snapshot. A snapshot is written whenever the ratings change, up to
 * every two hours in season, so "since the previous one" would be 0 for nearly everyone
 * and would change several times a day.
 *
 * The older snapshot must have games in it. Preseason snapshots are alphabetical, and
 * comparing with one would show the whole table jumping.
 *
 * Returns a Map of slug → places. Empty in a season's first week. A team missing from the
 * older snapshot is missing here too: there is no movement to report, which is not 0.
 */
async function weeklyTrend(db, { source, season, state, snapshotId, rows }) {
  const [[base]] = await db.execute(
    `SELECT rs.id FROM rankings_snapshots rs
       JOIN rankings_snapshots cur ON cur.id = ?
      WHERE rs.source = ? AND rs.season = ? AND rs.state = ?
        AND rs.captured_at <= cur.captured_at - INTERVAL 7 DAY
        AND EXISTS (SELECT 1 FROM ranking_entries re
                     WHERE re.snapshot_id = rs.id AND re.record_wins + re.record_losses > 0)
      ORDER BY rs.captured_at DESC LIMIT 1`, [snapshotId, source, season, state]);
  if (!base) return new Map();
  const [before] = await db.execute(
    `SELECT t.slug, re.rank_position FROM ranking_entries re
       JOIN teams t ON t.id = re.team_id WHERE re.snapshot_id = ?`, [base.id]);
  const was = new Map(before.map(r => [r.slug, r.rank_position]));
  return new Map(rows.filter(r => was.has(r.slug))
    .map(r => [r.slug, was.get(r.slug) - r.rank_position]));
}

module.exports = { weeklyTrend };
