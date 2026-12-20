const axios   = require('axios');
const cheerio = require('cheerio');

const SEASON   = parseInt(process.env.SEASON || '2026');
const DELAY_MS = 400;

// ─── School → teamId mapping ────────────────────────────────────────────────
const SCHOOLS = [
  { id:   7, teamId: 'aloha_southridge' },
  { id:  20, teamId: 'beaverton'        },
  { id: 131, teamId: 'bend_caldera'     },
  { id: 479, teamId: 'burns'            },
  { id: 288, teamId: 'canby'            },
  { id: 243, teamId: 'central_catholic' },
  { id:  10, teamId: 'century'          },
  { id: 201, teamId: 'corvallis'        },
  { id: 360, teamId: 'forest_grove'     },
  { id:  14, teamId: 'glencoe'          },
  { id:   1, teamId: 'grant'            },
  { id: 178, teamId: 'hillsboro'        },
  { id:  13, teamId: 'hood_river'       },
  { id:   9, teamId: 'ida_b_wells'      },
  { id: 199, teamId: 'jesuit'           },
  { id:   4, teamId: 'lake_oswego'      },
  { id:  19, teamId: 'lakeridge'        },
  { id:  79, teamId: 'liberty'          },
  { id:  11, teamId: 'lincoln'          },
  { id: 183, teamId: 'marist'           },
  { id: 476, teamId: 'mountainside'     },
  { id: 289, teamId: 'mt_view'          },
  { id: 182, teamId: 'nelson'           },
  { id: 204, teamId: 'newberg'          },
  { id: 177, teamId: 'oes'              },
  { id:  21, teamId: 'oregon_city'      },
  { id:   3, teamId: 'roseburg'         },
  { id:  18, teamId: 'sheldon'          },
  { id:  57, teamId: 'sherwood'         },
  { id: 200, teamId: 'south_eugene'     },
  { id:  17, teamId: 'sprague'          },
  { id: 163, teamId: 'summit'           },
  { id:   2, teamId: 'sunset'           },
  { id:  56, teamId: 'thurston'         },
  { id:  12, teamId: 'tigard'           },
  { id: 167, teamId: 'tualatin'         },
  { id: 330, teamId: 'west_albany'      },
  { id:   8, teamId: 'west_linn'        },
  { id:  25, teamId: 'west_salem'       },
  { id:  23, teamId: 'westview'         },
  { id:  80, teamId: 'wilsonville'      },
];

const MONTH_MAP = {
  january: 1, february: 2, march:     3, april:   4,
  may:     5, june:     6, july:      7, august:  8,
  september: 9, october: 10, november: 11, december: 12,
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// "21st" → 21, "3rd" → 3
function parseDay(text) {
  const n = parseInt(text.replace(/\D/g, ''), 10);
  return isNaN(n) ? null : n;
}

// "W 11-7" → { result:'W', teamScore:11, oppScore:7, isOT:false }
// "L 4-5 OT" → { result:'L', teamScore:4, oppScore:5, isOT:true }
function parseResult(text) {
  const empty = { result: null, teamScore: null, oppScore: null, isOT: false };
  if (!text || !text.trim()) return empty;

  const t    = text.trim();
  const isOT = /OT/i.test(t);
  const m    = t.match(/^([WLwl])\s+(\d+)-(\d+)/);
  if (!m) return { ...empty, isOT };

  return {
    result:    m[1].toUpperCase(),
    teamScore: parseInt(m[2], 10),
    oppScore:  parseInt(m[3], 10),
    isOT,
  };
}

// The season a team page shows, from its "2026 Beaverton Beavers Schedule" heading, or
// null when there is no such heading. OHSLA's rows carry only month and day; the YEAR we
// store comes from SEASON. So a page showing a different season than SEASON must never be
// written: in January, SEASON=2027 against pages still showing 2026 would re-date the whole
// 2026 season as 2027, and SEASON=2026 against 2027 pages would do the reverse.
function seasonShown(text) {
  // The live page writes the heading as `<span class="h2Black">2026&nbsp;Beaverton&nbsp;Beavers
  // Schedule</span>` with CRLF line ends, so non-breaking spaces and \r are normalized first.
  // The heading is a line of its own; the nav's "2027 Calendar" and "JV Schedule" are not.
  const t = String(text).replace(/\u00a0/g, ' ').replace(/\r/g, '');
  const m = t.match(/^[ \t]*(20\d{2})[ \t]+[^\n]{1,80}?[ \t]Schedule[ \t]*$/m);
  return m ? Number(m[1]) : null;
}

// Fetch and parse one team's OHSLA schedule page
async function scrapeTeam(schoolId, teamId, seasons = new Map()) {
  const url = `https://ohsla.net/BHS/school.asp?id=${schoolId}`;

  const { data: html } = await axios.get(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VarsityLaxScraper/1.0)' },
    timeout: 15000,
  });

  const $      = cheerio.load(html);
  const heading = $('span.h2Black').filter((_, el) => /Schedule/.test($(el).text())).first().text();
  seasons.set(teamId, seasonShown(heading ? `\n${heading}\n` : $('body').text()));
  const games  = [];
  let curMonth = null;

  $('tr').each((_, row) => {
    const cells     = $(row).find('td');
    const rowText   = $(row).text().replace(/\s+/g, ' ').trim().toLowerCase();

    // ── Month header ──────────────────────────────────────────────────────
    // OHSLA renders month names as a single-cell row spanning all columns
    const monthNum = MONTH_MAP[rowText];
    if (monthNum) {
      curMonth = monthNum;
      return; // continue
    }

    // ── Game row ──────────────────────────────────────────────────────────
    // Requires 7+ cells and an established month
    if (cells.length < 7 || curMonth === null) return;

    const dayNum = parseDay($(cells[2]).text().trim());
    if (!dayNum) return;

    const month = String(curMonth).padStart(2, '0');
    const day   = String(dayNum).padStart(2, '0');
    const date  = `${SEASON}-${month}-${day}`;

    const timeRaw   = $(cells[3]).text().trim();
    const time      = timeRaw || null;

    const oppRaw    = $(cells[4]).text().replace(/\s+/g, ' ').trim();
    if (!oppRaw) return; // blank row — skip

    const isHome       = !oppRaw.startsWith('@');
    const opponent     = oppRaw.replace(/^@\s*/, '').trim();

    const confText     = $(cells[5]).text().trim().toLowerCase();
    const isConference = confText === 'yes';

    const resultText   = cells.length > 6 ? $(cells[6]).text().trim() : '';
    const { result, teamScore, oppScore, isOT } = parseResult(resultText);

    games.push({
      teamId,
      date,
      time,
      opponent,
      isHome,
      isConference,
      result:    result    ?? null,
      teamScore: teamScore ?? null,
      oppScore:  oppScore  ?? null,
      isOT:      isOT      ?? false,
      season:    SEASON,
      scrapedAt: new Date(),
    });
  });

  return games;
}

// Scrape all 41 teams with a polite delay between requests
async function scrapeOHSLA() {
  console.log(`[OHSLA] Scraping ${SCHOOLS.length} team schedules (${DELAY_MS}ms delay)...`);
  const allGames = [];
  const seasons  = new Map();   // teamId → season its page shows (null: no heading found)

  for (const { id, teamId } of SCHOOLS) {
    try {
      const games = await scrapeTeam(id, teamId, seasons);
      allGames.push(...games);
      console.log(`[OHSLA]   ${teamId.padEnd(20)} → ${games.length} games`);
    } catch (err) {
      console.error(`[OHSLA]   ${teamId} (id=${id}) failed: ${err.message}`);
    }
    await sleep(DELAY_MS);
  }

  // SEASON GATE. Thrown, not logged per team: one mismatched page means OHSLA is mid-flip,
  // and writing the rest would mix two seasons under one year. index.js catches it, logs
  // an 'ohsla' error row, and writes nothing from this run.
  const wrong = [...seasons].filter(([, y]) => y !== null && y !== SEASON);
  if (wrong.length) {
    const shown = [...new Set(wrong.map(([, y]) => y))].join(', ');
    throw new Error(`OHSLA pages show season ${shown} but SEASON=${SEASON} ` +
      `(${wrong.length} of ${seasons.size} pages, e.g. ${wrong.slice(0, 3).map(([t]) => t).join(', ')}); nothing written`);
  }
  const unknown = [...seasons].filter(([, y]) => y === null).length;
  if (unknown) console.warn(`[OHSLA] ⚠ ${unknown} page(s) had no "<year> … Schedule" heading; season not checked for them`);

  console.log(`[OHSLA] Total: ${allGames.length} games across ${SCHOOLS.length} teams`);
  return allGames;
}

module.exports = { scrapeOHSLA, seasonShown };
