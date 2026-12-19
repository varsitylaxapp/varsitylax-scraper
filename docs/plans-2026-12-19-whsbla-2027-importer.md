# 2027 WHSBLA game importer: plan (2026-12-19)

Status: **plan only, no code yet.** Trigger: before the first 2027 WHSBLA export is
imported (backlog: "WHSBLA takeover of LaxNumbers rows").

## Why a new script, not another edit to import-whsbla.js

`import-whsbla.js` is a 2026 one-off: hard-coded `SEASON`, a scratchpad input path that no
longer exists, autocommit writes, and a takeover that is half broken (backlog fixtures A/B).
`import-whsbla-2027.js` only seeds divisions. New script: `scripts/import-whsbla-games.js
--season=YYYY --input=DIR [--commit]`, reusing the 2026 script's alias and roster-lock logic.

## What it must do

1. **Season is an argument.** Strict parse, 2000–2100, no default. Same rule as the
   LaxNumbers core.
2. **`--input=DIR`.** The export folder (the xlsx Brandon sends, plus extract output).
   Commit `wa-classes.json`'s source, or derive divisions from `team_seasons` for that season.
3. **Take over by row id** (backlog fix 1). When the unordered-pair lookup finds a
   lower-priority owner (LaxNumbers 50 < WHSBLA 90), `UPDATE games … WHERE id = ?`, setting
   WHSBLA's home/away teams, scores, time, type and status. Works on the current `uq_game`
   (section I is already in prod since window #6).
4. **Conflict cleanup** (fix 2). Log a home/away flip to `source_conflicts`; resolve rows
   whose owner was the previous source.
5. **One transaction per run** (fix 3). The playoff-bracket check runs *before* commit;
   failure rolls back everything.
6. **Forfeits.** Set `is_forfeit` from the Notation column, never `note=Forfeit` in
   `status_note` (the bug window #6 cleaned up).
7. **Dry run by default**, printing the insert / takeover / unchanged / conflict ladder, like
   the LaxNumbers importer.

## The time-zone bug (fix in the same diff)

`import-whsbla.js:375` compares the stored kickoff as
`new Date(existing.game_datetime).toISOString()`. `game_datetime` is a **Pacific wall-clock**
DATETIME; mysql2 hands it back as a Date at the *process's* local time, and `toISOString()`
converts that to UTC. On Railway (UTC) the two cancel out by luck. Run from a Pacific Mac,
every stored 7:00pm reads as 02:00 next day, so every timed game is logged as a
`game_datetime` conflict, and a takeover would compare against the wrong value.

Fix: never round-trip a DATETIME through `Date`. Select it as text
(`DATE_FORMAT(game_datetime, '%Y-%m-%dT%H:%i:%s')`) and compare strings. The export's
times are Pacific already (all WHSBLA schools are in Washington). Test: run the comparison
with `TZ=America/Los_Angeles` and `TZ=UTC` and require identical output.

## Proof before production

- Staging: re-run fixtures A and B (backlog). B must end as one WHSBLA-owned row, Juanita
  at home, 7–14. A LaxNumbers run afterwards inserts 0 rows.
- Replay the 2026 export into a staging copy: 0 inserts, 0 takeovers, 0 time conflicts.
- Production is its own window, with Spencer's go, once a 2027 export exists.

## Not in this plan

Sportability 10-day polling (still blocked on WHSBLA's data-access answer); the October
final classification list (separate script, already planned).
