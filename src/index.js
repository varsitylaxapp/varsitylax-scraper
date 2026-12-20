require('dotenv').config();
const cron = require('node-cron');
const db   = require('./db');
const { scrapeLaxNumbers, logOutboundIpv4 } = require('./scrapers/laxnumbers');
const { scrapeLaxPower }   = require('./scrapers/laxpower');
const { scrapeOHSLA }      = require('./scrapers/ohsla');
const dualWrite            = require('./dual-write');
const { enabledStates, DEFAULT_STATE } = require('./config/states');
const { gamesJobConfig, runLaxNumbersGames } = require('./laxnumbers-games/cron');

const SEASON = parseInt(process.env.SEASON || '2026');

// WRITE_MODE (runbook E2/E6): 'legacy' (default) | 'dual' | 'v2'
const WRITE_MODE  = process.env.WRITE_MODE || 'legacy';
const writeLegacy = WRITE_MODE !== 'v2';
const writeV2     = WRITE_MODE !== 'legacy';

// LaxNumbers game job (diff 8): OFF unless LAXNUMBERS_GAMES_STATES is set; writes only
// with LAXNUMBERS_GAMES_COMMIT=1. Read once, here, so a bad value stops the process at
// boot instead of failing quietly every run (src/laxnumbers-games/cron.js).
const GAMES_JOB = gamesJobConfig(process.env);

async function upsertLaxNumbers(rankings) {
  const sql = `
    INSERT INTO laxnumbers_rankings
      (season, rank_position, team_name, record, wins, losses, rating, agd, sched, scraped_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      team_name = VALUES(team_name), record = VALUES(record),
      wins = VALUES(wins), losses = VALUES(losses), rating = VALUES(rating),
      agd = VALUES(agd), sched = VALUES(sched), scraped_at = VALUES(scraped_at)
  `;
  for (const r of rankings) {
    await db.execute(sql, [r.season, r.rank, r.teamName, r.record, r.wins, r.losses, r.rating, r.agd, r.sched, r.scrapedAt]);
  }
}

async function upsertLaxPower(rankings) {
  const sql = `
    INSERT INTO laxpower_rankings
      (season, rank_position, team_name, record, wins, losses, consensus, scraped_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      team_name = VALUES(team_name), record = VALUES(record),
      wins = VALUES(wins), losses = VALUES(losses), consensus = VALUES(consensus),
      scraped_at = VALUES(scraped_at)
  `;
  for (const r of rankings) {
    await db.execute(sql, [r.season, r.rank, r.teamName, r.record, r.wins, r.losses, r.consensus, r.scrapedAt]);
  }
}

async function upsertOHSLA(games) {
  const sql = `
    INSERT INTO team_schedules
      (team_id, game_date, game_time, opponent, is_home, is_conference,
       result, team_score, opp_score, is_ot, season, scraped_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      game_time     = VALUES(game_time),
      is_home       = VALUES(is_home),
      is_conference = VALUES(is_conference),
      result        = VALUES(result),
      team_score    = VALUES(team_score),
      opp_score     = VALUES(opp_score),
      is_ot         = VALUES(is_ot),
      scraped_at    = VALUES(scraped_at)
  `;
  for (const g of games) {
    await db.execute(sql, [
      g.teamId, g.date, g.time, g.opponent,
      g.isHome, g.isConference,
      g.result, g.teamScore, g.oppScore, g.isOT,
      g.season, g.scrapedAt,
    ]);
  }
}

async function logScrape(source, count, status, errorMessage = null, state = DEFAULT_STATE) {
  try {
    await db.execute(
      'INSERT INTO scrape_log (source, state, teams_scraped, status, error_message) VALUES (?, ?, ?, ?, ?)',
      [source, state, count, status, errorMessage]
    );
  } catch (e) {
    console.error('[log] Failed to write scrape_log:', e.message);
  }
}

async function runAll() {
  console.log(`\n[${new Date().toISOString()}] Starting scrape run (WRITE_MODE=${WRITE_MODE})`);

  // ── LaxNumbers rankings — one pass per rankings-enabled state ─────────────
  // Source strings stay byte-identical ('laxnumbers', 'laxnumbers-v2'); the new
  // scrape_log.state column disambiguates. Only Oregon is registered today, so
  // this loop runs exactly once and the run is unchanged.
  for (const st of enabledStates('hasRankings')) {
    const isDefault = st.code === DEFAULT_STATE;
    try {
      const rankings = await scrapeLaxNumbers(st);
      // v1 tables have no state column and are on the Sunset path, so only
      // Oregon is ever written there. Additional states are v2-only by design.
      if (writeLegacy && isDefault) {
        await upsertLaxNumbers(rankings);
        await logScrape('laxnumbers', rankings.length, 'success', null, st.code);
        console.log(`[LaxNumbers] ✓ ${rankings.length} teams saved (legacy)`);
      }
      if (writeV2) {
        const r = await dualWrite.writeRankings('laxnumbers', rankings, st.code);
        await logScrape('laxnumbers-v2', rankings.length, r.unresolved.length ? 'partial' : 'success',
          r.unresolved.length ? `unresolved: ${r.unresolved.join(', ')}` : null, st.code);
        console.log(`[LaxNumbers:${st.code}] ✓ v2: ${r.snapshotId ? r.entries + ' entries, snapshot ' + r.snapshotId : 'unchanged, snapshot skipped'}${r.unresolved.length ? ' — UNRESOLVED: ' + r.unresolved.join(', ') : ''}`);
      }
    } catch (err) {
      console.error(`[LaxNumbers:${st.code}] ✗`, err.message);
      await logScrape('laxnumbers', 0, 'error', err.message, st.code);
    }
  }
  // One line per run, pass or fail, so every run records which network it left from.
  // A no-op if a failure above already logged it. Never throws.
  await logOutboundIpv4();

  // ── LaxPower rankings ─────────────────────────────────────────────────────
  try {
    const rankings = await scrapeLaxPower();
    if (writeLegacy) {
      await upsertLaxPower(rankings);
      await logScrape('laxpower', rankings.length, 'success');
      console.log(`[LaxPower] ✓ ${rankings.length} teams saved (legacy)`);
    }
    if (writeV2) {
      const r = await dualWrite.writeRankings('laxpower', rankings);
      await logScrape('laxpower-v2', rankings.length, r.unresolved.length ? 'partial' : 'success',
        r.unresolved.length ? `unresolved: ${r.unresolved.join(', ')}` : null);
      console.log(`[LaxPower] ✓ v2: ${r.snapshotId ? r.entries + ' entries, snapshot ' + r.snapshotId : 'unchanged, snapshot skipped'}${r.unresolved.length ? ' — UNRESOLVED: ' + r.unresolved.join(', ') : ''}`);
    }
  } catch (err) {
    console.error('[LaxPower] ✗', err.message);
    await logScrape('laxpower', 0, 'error', err.message);
  }

  // ── OHSLA schedules ───────────────────────────────────────────────────────
  try {
    const games = await scrapeOHSLA();
    if (writeLegacy) {
      await upsertOHSLA(games);
      await logScrape('ohsla', games.length, 'success');
      console.log(`[OHSLA] ✓ ${games.length} games saved (legacy)`);
    }
    if (writeV2) {
      const r = await dualWrite.writeGames(games, 'ohsla');
      await logScrape('ohsla-v2', r.written, r.unresolved.length ? 'partial' : 'success',
        r.unresolved.length ? `unresolved: ${r.unresolved.join(', ')}` : null);
      console.log(`[OHSLA] ✓ v2: ${r.written} matchups upserted, ${r.pruned} stale pruned${r.unresolved.length ? ` — UNRESOLVED (${r.skipped}): ` + r.unresolved.join(', ') : ''}`);
    }
  } catch (err) {
    console.error('[OHSLA] ✗', err.message);
    await logScrape('ohsla', 0, 'error', err.message);
  }

  // ── LaxNumbers games — after OHSLA; OFF by default (diff 8) ────────────────
  // Never throws: a failure is logged (and on a committing run written to scrape_log
  // as source 'laxnumbers-games'), and the run still reaches [done].
  await runLaxNumbersGames({ pool: db, config: GAMES_JOB, season: SEASON, logScrape });

  console.log('[done]\n');
}

const useCron = process.argv.includes('--cron');

/**
 * CRON_SEASON_MONTHS "2-5" (default: February through May). February because Arizona and
 * the other LaxNumbers states start before Oregon's March opener. A malformed value stops
 * the process at boot rather than quietly running the wrong schedule.
 */
function seasonMonths(raw) {
  const v = String(raw ?? '').trim() || '2-5';
  const m = v.match(/^(\d{1,2})-(\d{1,2})$/);
  const from = m && Number(m[1]), to = m && Number(m[2]);
  if (!m || from < 1 || to > 12 || from > to) throw new Error(`CRON_SEASON_MONTHS must look like "2-5", got ${JSON.stringify(raw)}`);
  return { from, to };
}
const inSeason = (d, { from, to }) => { const m = d.getMonth() + 1; return m >= from && m <= to; };

if (useCron) {
  // LOCAL RUNS ONLY: production is a Railway cron service (`node src/index.js`, every 2 h)
  // and never takes this branch.
  // IN-SEASON IS DECIDED AT EACH TICK, not at boot. It used to be computed once when the
  // process started, so a cron deployed in the off-season stayed on its daily schedule
  // all spring unless something happened to redeploy it. Now the job ticks every two
  // hours all year; out of season only the 06:00 tick runs (the old daily schedule).
  const window = seasonMonths(process.env.CRON_SEASON_MONTHS);
  console.log(`[cron] every 2h in months ${window.from}–${window.to}, otherwise daily at 06:00`);
  cron.schedule('0 */2 * * *', () => {
    const now = new Date();
    if (inSeason(now, window) || now.getHours() === 6) return runAll();
  });
  runAll();
} else {
  runAll().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
}
