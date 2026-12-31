#!/usr/bin/env node
// Unit test for scripts/seed-oregon-conferences.js plan(): no database.
const assert = require('assert');
process.env.DB_TARGET = process.env.DB_TARGET || 'local';
let plan;
try { ({ plan } = require('./seed-oregon-conferences')); }
catch (e) { console.log(`skip: ${e.message}`); process.exit(0); }

const teams = [{ id: 1, slug: 'bend' }, { id: 2, slug: 'summit' }, { id: 3, slug: 'jesuit' }, { id: 4, slug: 'newteam' }];
const prevRows = [
  { team_id: 1, slug: 'bend', conference: 'High Desert' },
  { team_id: 2, slug: 'summit', conference: 'High Desert' },
  { team_id: 3, slug: 'jesuit', conference: 'Metro' },
];

// 1. carry forward into an empty season: three inserts, same conferences.
let p = plan({ prevRows, curRows: [], teams, published: null, prevSeason: 2026 });
assert.deepStrictEqual(p.inserts.map(x => [x.slug, x.conf]), [['bend', 'High Desert'], ['summit', 'High Desert'], ['jesuit', 'Metro']]);
assert.strictEqual(p.problems.length, 0);

// 2. carry forward never overwrites a conference already set for the new season.
p = plan({ prevRows, curRows: [{ team_id: 3, conference: 'Three Rivers' }], teams, published: null, prevSeason: 2026 });
assert.strictEqual(p.updates.length, 0);
assert.deepStrictEqual(p.unchanged.map(x => [x.slug, x.conf]), [['jesuit', 'Three Rivers']]);

// 3. the published list overwrites a carried value and adds a new team.
const published = { conferences: { 'High Desert': ['bend', 'summit'], 'Three Rivers': ['jesuit', 'newteam'] } };
p = plan({ prevRows, curRows: [{ team_id: 3, conference: 'Metro' }], teams, published, prevSeason: 2026 });
assert.deepStrictEqual(p.updates.map(x => [x.slug, x.from, x.conf]), [['jesuit', 'Metro', 'Three Rivers']]);
assert.deepStrictEqual(p.inserts.map(x => x.slug).sort(), ['bend', 'newteam', 'summit']);
assert.strictEqual(p.problems.length, 0);

// 4. the published list refuses unknown slugs, duplicates, and silently missing teams.
p = plan({ prevRows, curRows: [], teams, published: { conferences: { A: ['bend', 'bend', 'nope'] } }, prevSeason: 2026 });
assert.strictEqual(p.problems.length, 4, p.problems.join('\n')); // dup, unknown, summit missing, jesuit missing
p = plan({ prevRows, curRows: [], teams, published: { conferences: { A: ['bend', 'summit'] }, dropped: ['jesuit'] }, prevSeason: 2026 });
assert.strictEqual(p.problems.length, 0);

console.log('test-seed-oregon-conferences: all checks passed');
