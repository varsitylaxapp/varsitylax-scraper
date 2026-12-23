/** Preseason (all 0-0) rankings are served as an empty list. Run: node scripts/test-unplayed-rankings.js */
const http = require('http');
const { isUnplayed } = require('../src/unplayed-rankings');

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : `  ${detail}`}`);
  if (!ok) failures++;
};

console.log('1. isUnplayed');
const r = (wins, losses) => ({ wins, losses });
check('all 0-0 → unplayed', isUnplayed([r(0, 0), r(0, 0)]));
check('one win anywhere → played', !isUnplayed([r(0, 0), r(1, 0)]));
check('one loss anywhere → played', !isUnplayed([r(0, 0), r(0, 1)]));
check('no records published (null) → left alone', !isUnplayed([r(null, null), r(null, null)]));
check('empty list → not a placeholder', !isUnplayed([]));

// The real router, with the database replaced: 2027 is a placeholder, 2026 is played,
// 2025 has no snapshot at all.
const dbPath = require.resolve('../src/db');
const row = (rank, slug, wins, losses, rating) => ({
  rank_position: rank, slug, teamName: slug, wins, losses, rating, agd: 0, sched: 0,
  divisionName: null, divisionIsDefault: null,
});
const ENTRIES = {
  2027: [row(1, 'aloha_southridge', 0, 0, '0.00'), row(2, 'beaverton', 0, 0, '0.00')],
  2026: [row(1, 'oes', 17, 1, '83.96'), row(2, 'west_linn', 14, 6, '83.50')],
};
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true, exports: {
    async execute(sql, params) {
      if (/FROM rankings_snapshots/.test(sql)) {
        const season = params[1];
        return [ENTRIES[season] ? [{ id: season, captured_at: '2026-12-23T14:02:16.000Z' }] : []];
      }
      if (/FROM ranking_entries/.test(sql)) return [ENTRIES[params[1]]];
      throw new Error(`unexpected query: ${sql}`);
    },
  },
};
const app = require('express')();
app.use('/api/v2', require('../src/api-v2'));

const server = http.createServer(app).listen(0, '127.0.0.1', async () => {
  const get = async path => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v2${path}`);
    return { status: res.status, body: await res.json() };
  };
  console.log('\n2. the endpoints');
  for (const source of ['laxnumbers', 'laxpower']) {
    const pre = await get(`/rankings/${source}?season=2027&state=OR`);
    check(`${source} preseason → 200, no rows`, pre.status === 200 && pre.body.rankings.length === 0, JSON.stringify(pre));
    const played = await get(`/rankings/${source}?season=2026&state=OR`);
    check(`${source} played season → rows kept`, played.body.rankings.length === 2, JSON.stringify(played));
    check(`${source} no snapshot → still 404`, (await get(`/rankings/${source}?season=2025&state=OR`)).status === 404);
  }
  const both = await get('/rankings/both?season=2027&state=OR');
  check('both, preseason → no rows', both.body.laxnumbers.rankings.length === 0 && both.body.laxpower.rankings.length === 0);

  console.log(failures ? `\nFAIL — ${failures} check(s)` : '\nPASS — all checks');
  process.exit(failures ? 1 : 0);
});
