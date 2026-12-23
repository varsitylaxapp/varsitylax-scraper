# The 2027 season flip: runbook (2026-12-19)

Status: **plan + guard code on branch `season-flip-2027`. No Railway variable has changed.**
Every step that changes a Railway variable redeploys that service and waits for Spencer's go.

## What is keyed to the season

| Thing | Where | Today |
|---|---|---|
| `SEASON` | cron + API env, default `2026` | the year stamped on every scraped row; the API's default `season` |
| `APP_CURRENT_SEASON` | API env, unset = `2026` | `/states.currentSeason`: which season the app shows |
| OHSLA dates | `src/scrapers/ohsla.js` | rows carry month/day only; **the year comes from `SEASON`** |
| LaxNumbers ratings + game job | `y=${SEASON}` | game job is OFF (`LAXNUMBERS_GAMES_STATES` unset) |
| Cron frequency | Railway cron service `varsitylax-cron` | every 2 h, all year (`0 */2 * * *`) |

## Hazards found, fixed on this branch

1. **OHSLA would re-date a whole season.** Its pages say "2026 Beaverton Beavers Schedule"
   but each row is only "March 16th". With `SEASON=2027` against pages still on 2026, every
   2026 game would be written again as a 2027 game; the reverse in February. **Fix:** the
   scraper reads each page's heading year and, if any page differs from `SEASON`, throws:
   the OHSLA step logs one error and writes nothing that run. A page with no heading is
   warned about, not refused.
2. **Correction (same day):** production does NOT use the in-process schedule. Railway runs
   `varsitylax-cron` as a Railway cron service (`node src/index.js`, schedule `0 */2 * * *`),
   so it already runs every two hours all year, whatever the month. The `--cron` path in
   `src/index.js` is only used when running locally. The per-tick window and
   `CRON_SEASON_MONTHS` (default `2-5`) apply to that local path only; they are harmless in
   production and change nothing there. If daily runs are wanted off-season, that is a
   change to the Railway cron schedule, not to code.
3. **An empty rankings snapshot.** Before LaxNumbers has 2027 ratings, a 2027 scrape can
   return nothing, and `writeRankings` would store an empty snapshot that then beats the
   API's 404 "no snapshot for season". **Fix:** no snapshot is written with 0 resolved rows.

Tests: `node scripts/test-season-flip.js` (new), all other `scripts/test-*.js` unchanged.

## The order

Because of guard 1 the order is forgiving: `SEASON` can flip early, and OHSLA simply
refuses until its own pages flip, then starts working on its own.

1. **Merge the open PRs** (#1 read cap, #2 WHSBLA importer, this one). Off-season, nothing
   visible changes: OHSLA pages say 2026 and `SEASON` is 2026.
2. **Mid-January: `SEASON=2027` on the cron.** After-deploy check as in RELEASE.md (one of
   the three static IPs, `✓` on the ratings). Expect, until OHSLA posts 2027 schedules:
   `[OHSLA] ✗ OHSLA pages show season 2026 but SEASON=2027`, one `ohsla` error row a run.
   No health endpoint watches OHSLA, so nothing alerts; that is intended.
3. **LaxNumbers game job on (around Jan 31, when AZ has games):**
   `LAXNUMBERS_GAMES_STATES=AZ,ID,MT,NV,WA`, `LAXNUMBERS_GAMES_COMMIT=1`, the same staged
   checks as plans-2026-11-16 §1. Cap is 240 once #1 is merged.
4. **Seed 2027 season rows** once each state has 2027 games or a snapshot:
   `seed-team-seasons.js --states=AZ,ID,MT,NV --season 2027` (dry run, then `--apply`).
   Washington's 2027 divisions are already seeded from the draft; replace them when the
   final list arrives. Oregon's 2027 conferences wait on OHSLA (after Feb 4).
5. **API: `SEASON=2027` and `APP_CURRENT_SEASON=2027` together,** when 2027 has something
   to show (first OHSLA 2027 schedule or first 2027 rankings **with a game played**: the
   2027 snapshots stored since 2026-12-23 are all 0-0 placeholders, and the API must have
   the unplayed-rankings rule deployed first). Until then the app keeps
   showing 2026 final.
6. **First WHSBLA 2027 export:** `import-whsbla-games.js --season=2027` (PR #2), staging
   first, then its own production window.
7. **Before the playoffs:** 2027 `playoff_formats` (seed-playoff-formats.js).

## Open questions for Spencer

- Does 2.0.0 key every request on `currentSeason`? If any screen falls back to a compiled
  2026, step 5 must wait for 2.0.0 to be the version most people run.
- Are 1.6.0 users fine seeing 2026 until they update? (1.6.0 predates `currentSeason`.)
