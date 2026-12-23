/**
 * Is this rankings list a preseason placeholder?
 *
 * LaxNumbers publishes a season's page before anyone has played: every team 0-0 with a
 * rating of 0, in alphabetical order. The scrape is right to store it (seed-team-seasons.js
 * reads team lists from it), but served as rankings it makes the alphabetically first team
 * "#1". The API therefore answers with an empty list until one team has a game.
 *
 * Only an explicit 0-0 counts as unplayed. A source that publishes no records (null) is
 * left alone.
 */
function isUnplayed(rankings) {
  return rankings.length > 0 && rankings.every(r => r.wins === 0 && r.losses === 0);
}

module.exports = { isUnplayed };
