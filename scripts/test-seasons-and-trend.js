/**
 * `/states` → seasons and rankings → trend, against a real database.
 *
 * Needs an EMPTY local MySQL or MariaDB; it creates the few tables it reads:
 *   TEST_DATABASE_URL=mysql://root@127.0.0.1:3399/vl_test node scripts/test-seasons-and-trend.js
 * Refuses any host but this machine, and any database that already has tables.
 */
const http = require('http');
const mysql = require('mysql2/promise');

const url = new URL(process.env.TEST_DATABASE_URL || 'missing:');
if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
  console.error('TEST_DATABASE_URL must be set and point at 127.0.0.1');
  process.exit(1);
}

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};

(async () => {
  const db = mysql.createPool({ uri: url.href, multipleStatements: true });
  const [tables] = await db.query('SHOW TABLES');
  if (tables.length) { console.error('database is not empty; refusing'); process.exit(1); }
  await db.query(`
    CREATE TABLE teams (id INT PRIMARY KEY, slug VARCHAR(64), name VARCHAR(64), state CHAR(2) NULL);
    CREATE TABLE divisions (id VARCHAR(16) PRIMARY KEY, name VARCHAR(16), is_default TINYINT);
    CREATE TABLE team_seasons (team_id INT, season SMALLINT UNSIGNED, division_id VARCHAR(16));
    CREATE TABLE games (id INT AUTO_INCREMENT PRIMARY KEY, season SMALLINT UNSIGNED,
      home_team_id INT, away_team_id INT, status VARCHAR(16));
    CREATE TABLE rankings_snapshots (id INT PRIMARY KEY, source VARCHAR(16), state CHAR(2),
      season SMALLINT UNSIGNED, captured_at DATETIME);
    CREATE TABLE ranking_entries (snapshot_id INT, team_id INT, rank_position TINYINT UNSIGNED,
      rating DECIMAL(8,2), agd DECIMAL(8,2), sched DECIMAL(8,2),
      record_wins TINYINT UNSIGNED NULL, record_losses TINYINT UNSIGNED NULL);
    INSERT INTO teams VALUES (1,'a','A','OR'),(2,'b','B','OR'),(3,'c','C','OR'),(4,'w','W','WA'),(5,'x','X',NULL);
    INSERT INTO games (season,home_team_id,away_team_id,status) VALUES
      (2026,1,2,'completed'),(2026,4,5,'completed'),(2027,4,5,'stale'),(2027,3,4,'scheduled');
    INSERT INTO rankings_snapshots VALUES
      (1,'laxnumbers','OR',2027,'2026-12-23 14:00:00'),
      (2,'laxnumbers','OR',2027,'2027-03-16 06:00:00'),
      (3,'laxnumbers','OR',2027,'2027-03-20 06:00:00'),
      (4,'laxnumbers','OR',2027,'2027-03-23 08:00:00'),
      (5,'laxnumbers','ID',2027,'2026-12-23 14:00:00'),
      (6,'laxnumbers','ID',2026,'2026-05-20 14:00:00'),
      (7,'laxnumbers','MT',2027,'2026-12-23 14:00:00'),
      (8,'laxnumbers','MT',2027,'2027-04-01 14:00:00');
    INSERT INTO ranking_entries VALUES
      (1,1,1,0,0,0,0,0),(1,2,2,0,0,0,0,0),(1,3,3,0,0,0,0,0),
      (2,1,1,80,0,0,1,0),(2,2,2,70,0,0,0,1),
      (3,2,1,80,0,0,1,1),(3,1,2,70,0,0,1,1),
      (4,2,1,85,0,0,3,1),(4,3,2,75,0,0,1,0),(4,1,3,70,0,0,1,2),
      (5,1,1,0,0,0,0,0),(6,1,1,60,0,0,5,2),
      (7,1,1,0,0,0,0,0),(8,1,1,60,0,0,1,0);
  `);

  const dbPath = require.resolve('../src/db');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
  const app = require('express')();
  app.use('/api/v2', require('../src/api-v2'));
  const server = await new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  const get = async p => (await fetch(`http://127.0.0.1:${server.address().port}/api/v2${p}`)).json();

  console.log('1. trend');
  const or = await get('/rankings/laxnumbers?season=2027&state=OR');
  const by = Object.fromEntries(or.rankings.map(r => [r.slug, r]));
  check('#2 → #1 over the week is +1, not 0 since the last snapshot', by.b.trend === 1, by.b);
  check('#1 → #3 is -2', by.a.trend === -2, by.a);
  check('not ranked a week ago → no key', !('trend' in by.c), by.c);
  check('appended last', Object.keys(by.a).at(-1) === 'trend', Object.keys(by.a));
  const mt = await get('/rankings/laxnumbers?season=2027&state=MT');
  check('only an unplayed snapshot to compare with → no key', mt.rankings.length === 1 && !('trend' in mt.rankings[0]), mt);

  console.log('\n2. seasons');
  const s = Object.fromEntries((await get('/states')).states.map(x => [x.code, x.seasons]));
  check('newest first', JSON.stringify(s.OR) === '[2027,2026]', s.OR);
  check('an away game counts, a stale one does not decide it', JSON.stringify(s.WA) === '[2027,2026]', s.WA);
  check('preseason snapshot does not add 2027', JSON.stringify(s.ID) === '[2026]', s.ID);
  check('no data → empty list', JSON.stringify(s.NV) === '[]', s.NV);

  console.log('\n3. seasons never slows or breaks /states');
  const { createSeasons } = require('../src/seasons');
  console.error = () => {};
  const t0 = Date.now();
  check('a hung database → null, quickly', await createSeasons({ execute: () => new Promise(() => {}) }, { coldWaitMs: 50 })() === null
    && Date.now() - t0 < 500);
  check('a failing database → null', await createSeasons({ execute: async () => { throw new Error('x'); } })() === null);
  let clock = 0, calls = 0, broken = false;
  const get2 = createSeasons({ async execute() { calls++; if (broken) throw new Error('x'); return [[{ state: 'OR', season: 2026 }]]; } }, { now: () => clock });
  await get2(); await get2();
  check('answers from memory', calls === 1, calls);
  clock = 11 * 60 * 1000; broken = true;
  const stale = await get2(); await new Promise(r => setTimeout(r, 5));
  check('old answer served while a refresh fails', stale?.get('OR')?.[0] === 2026 && (await get2())?.get('OR')?.[0] === 2026 && calls >= 2, calls);

  console.log(failures ? `\nFAIL — ${failures} check(s)` : '\nPASS — all checks');
  process.exit(failures ? 1 : 0);
})().catch(err => { console.log(err); process.exit(1); });
