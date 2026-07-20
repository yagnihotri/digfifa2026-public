#!/usr/bin/env node
/**
 * Bracket League scoring/validation tests against shared/bracket.mjs,
 * using the real knockout structure from shared/matches.json.
 * Run: node scripts/test-bracket-league.js
 * Exits 0 if every check passes, 1 otherwise (suitable for CI).
 */
const path = require("path");
const { pathToFileURL } = require("url");
const MATCHES = require(path.join(__dirname, "..", "shared", "matches.json"));

let failures = 0;
function check(label, cond, detail) {
  if (cond) console.log(`✓ ${label}`);
  else { console.error(`✗ ${label}${detail !== undefined ? ` — got: ${JSON.stringify(detail)}` : ""}`); failures++; }
}

(async () => {
  const lib = await import(pathToFileURL(path.join(__dirname, "..", "shared", "bracket.mjs")));
  const {
    BRACKET_MAX_POINTS, BRACKET_ROUND_POINTS, getBracketRounds, getBracketLockMatch,
    getBracketLockTime, getActualWinner, calcBracketPoints, calcBracketBreakdown,
    validateBracketPick, feederMatchIds, getBracketTreeOrder,
  } = lib;

  // Expected totals derived from the round-points table itself, so a
  // scoring rebalance can't silently strand these tests on old numbers.
  const PTS = BRACKET_ROUND_POINTS;
  const EXPECTED_MAX = 8 * PTS.R16 + 4 * PTS.QF + 2 * PTS.SF + PTS.FIN;

  const { r16, qf, sf, fin } = getBracketRounds(MATCHES);

  // ── Structure sanity ──
  check("8 R16, 4 QF, 2 SF, 1 final derived from MATCHES", r16.length === 8 && qf.length === 4 && sf.length === 2 && !!fin);
  check("3rd-place game is not part of the bracket rounds",
    ![...r16, ...qf, ...sf, fin].some(m => m.group === "3RD"));

  // ── Bracket lock derived from earliest R16 kickoff (not hardcoded) ──
  const expectedLock = MATCHES.filter(m => m.group === "R16")
    .sort((a, b) => new Date(a.date) - new Date(b.date))[0];
  const lockMatch = getBracketLockMatch(MATCHES);
  check(`Bracket lock match = earliest R16 kickoff (${expectedLock.id} @ ${expectedLock.date})`,
    lockMatch.id === expectedLock.id, lockMatch.id);
  check("Bracket lock time = 30 minutes before that kickoff",
    getBracketLockTime(MATCHES).getTime() === new Date(expectedLock.date).getTime() - 30 * 60 * 1000,
    getBracketLockTime(MATCHES).toISOString());

  // ── Tree display order: every match sits beside its true feeders ──
  const tree = getBracketTreeOrder(MATCHES);
  const adjacencyOk = (children, parents) =>
    parents.every((p, i) => {
      const f = feederMatchIds(p);
      return f.includes(children[2 * i]?.id) && f.includes(children[2 * i + 1]?.id);
    });
  check("Tree order: SF pair feeds the final in order", adjacencyOk(tree.sf, [tree.fin]));
  check("Tree order: each SF sits beside its two feeder QFs", adjacencyOk(tree.qf, tree.sf));
  check("Tree order: each QF sits beside its two feeder R16s", adjacencyOk(tree.r16, tree.qf));
  check("Tree order fixes kickoff-order trap (m107/m108 feed m115, not m114)",
    (() => { const i = tree.qf.findIndex(m => m.id === "m115");
      return i >= 0 && tree.r16[2 * i].id === "m107" && tree.r16[2 * i + 1].id === "m108"; })());

  // ── Build a synthetic finished tournament on the REAL bracket wiring ──
  // Every R16 slot gets two fake team names; team A wins every match and
  // winners propagate through feeders exactly like the real bracket.
  const results = {};
  const winnerOf = {};
  r16.forEach((m, i) => {
    const t1 = `Team A${i + 1}`, t2 = `Team B${i + 1}`;
    results[m.id] = { s1: 2, s2: 1, team1: t1, team2: t2 };
    winnerOf[m.id] = t1;
  });
  const loserOfR16 = {};
  r16.forEach((m, i) => { loserOfR16[m.id] = `Team B${i + 1}`; });
  for (const m of [...qf, ...sf, fin]) {
    const [f1, f2] = feederMatchIds(m);
    results[m.id] = { s1: 1, s2: 0, team1: winnerOf[f1], team2: winnerOf[f2] };
    winnerOf[m.id] = winnerOf[f1];
  }
  const champion = winnerOf[fin.id];

  const pickFromWinners = (winnerFor) => ({
    r16Winners: Object.fromEntries(r16.map(m => [m.id, winnerFor(m)])),
    qfWinners: Object.fromEntries(qf.map(m => [m.id, winnerFor(m)])),
    sfWinners: Object.fromEntries(sf.map(m => [m.id, winnerFor(m)])),
    champion: winnerFor(fin),
  });
  const actualPick = pickFromWinners(m => winnerOf[m.id]);
  // "All wrong" but path-consistent: the player advances every R16 LOSER
  // (Team B) through their own bracket — real team names, valid path,
  // zero correct picks.
  const wrongWinnerOf = {};
  r16.forEach(m => { wrongWinnerOf[m.id] = loserOfR16[m.id]; });
  for (const m of [...qf, ...sf, fin]) {
    wrongWinnerOf[m.id] = wrongWinnerOf[feederMatchIds(m)[0]];
  }
  const wrongPick = pickFromWinners(m => wrongWinnerOf[m.id]);

  // ── Scoring ──
  check(`Full correct bracket = max (${EXPECTED_MAX})`, calcBracketPoints(actualPick, results, MATCHES) === EXPECTED_MAX);
  check(`BRACKET_MAX_POINTS constant matches the round table (${EXPECTED_MAX})`,
    BRACKET_MAX_POINTS === EXPECTED_MAX);
  check("No bracket pick = 0", calcBracketPoints(null, results, MATCHES) === 0);
  check("All-wrong bracket = 0", calcBracketPoints(wrongPick, results, MATCHES) === 0);
  check(`Correct R16 only = ${8 * PTS.R16} (8 × ${PTS.R16})`,
    calcBracketPoints({ ...wrongPick, r16Winners: actualPick.r16Winners }, results, MATCHES) === 8 * PTS.R16);
  check(`Correct QF only = ${4 * PTS.QF} (4 × ${PTS.QF})`,
    calcBracketPoints({ ...wrongPick, qfWinners: actualPick.qfWinners }, results, MATCHES) === 4 * PTS.QF);
  check(`Correct SF only = ${2 * PTS.SF} (2 × ${PTS.SF})`,
    calcBracketPoints({ ...wrongPick, sfWinners: actualPick.sfWinners }, results, MATCHES) === 2 * PTS.SF);
  check(`Correct champion only = ${PTS.FIN}`,
    calcBracketPoints({ ...wrongPick, champion }, results, MATCHES) === PTS.FIN);

  // No result yet → 0 for that match, no penalty.
  const partialResults = { [r16[0].id]: results[r16[0].id], [r16[1].id]: results[r16[1].id] };
  check(`Only 2 R16 results in → full-correct bracket scores ${2 * PTS.R16} so far`,
    calcBracketPoints(actualPick, partialResults, MATCHES) === 2 * PTS.R16);
  check("Undecided match (no result) awards 0, not negative",
    calcBracketPoints(wrongPick, partialResults, MATCHES) === 0);

  // Drawn knockout with penalties → shootout winner scores.
  const penResults = { ...results, [r16[0].id]: { ...results[r16[0].id], s1: 1, s2: 1, pen1: 3, pen2: 4 } };
  check("Penalty shootout decides the actual winner",
    getActualWinner(r16[0].id, penResults, MATCHES) === penResults[r16[0].id].team2);
  const ovrResults = { ...results, [r16[0].id]: { ...results[r16[0].id], advancingOverride: results[r16[0].id].team2 } };
  check("Admin advancing-override takes priority over the score",
    getActualWinner(r16[0].id, ovrResults, MATCHES) === results[r16[0].id].team2);

  // 3rd-place game never scores bracket points.
  const third = MATCHES.find(m => m.group === "3RD");
  check("Breakdown has 15 rows (8+4+2+1), 3rd-place excluded",
    calcBracketBreakdown(actualPick, results, MATCHES).length === 15 &&
    !calcBracketBreakdown(actualPick, results, MATCHES).some(r => r.matchId === third?.id));

  // ── Validation ──
  const resolvedR16Teams = Object.fromEntries(r16.map(m => [m.id, { t1: results[m.id].team1, t2: results[m.id].team2 }]));

  check("Valid full bracket passes validation",
    validateBracketPick(actualPick, resolvedR16Teams, MATCHES).ok);
  check("Consistent all-losers bracket also passes (validity ≠ correctness)",
    validateBracketPick(wrongPick, resolvedR16Teams, MATCHES).ok);

  const missingR16 = JSON.parse(JSON.stringify(actualPick));
  delete missingR16.r16Winners[r16[0].id];
  check("Missing an R16 winner is rejected", !validateBracketPick(missingR16, resolvedR16Teams, MATCHES).ok);

  const seedCodePick = JSON.parse(JSON.stringify(actualPick));
  seedCodePick.r16Winners[r16[0].id] = r16[0].team1; // raw seed code like "W89"
  check("Raw seed code (e.g. W89) as a pick is rejected", !validateBracketPick(seedCodePick, resolvedR16Teams, MATCHES).ok);

  const tbdPick = JSON.parse(JSON.stringify(actualPick));
  tbdPick.r16Winners[r16[0].id] = "TBD";
  check("TBD as a pick is rejected", !validateBracketPick(tbdPick, resolvedR16Teams, MATCHES).ok);

  // Impossible path: a QF winner that didn't win either feeding R16 match.
  const impossible = JSON.parse(JSON.stringify(actualPick));
  const qf0feeders = feederMatchIds(qf[0]);
  impossible.qfWinners[qf[0].id] = loserOfR16[qf0feeders[0]]; // eliminated in this player's own R16
  check("QF winner not from the player's feeding R16 winners is rejected",
    !validateBracketPick(impossible, resolvedR16Teams, MATCHES).ok);

  // Impossible champion: a team the player didn't put in the final.
  const badChamp = JSON.parse(JSON.stringify(actualPick));
  badChamp.champion = winnerOf[sf.find(m => !feederMatchIds(fin).includes(m.id))?.id] || "Team B1";
  badChamp.champion = "Team B1"; // eliminated in R16 in this pick
  check("Champion not among the player's picked finalists is rejected",
    !validateBracketPick(badChamp, resolvedR16Teams, MATCHES).ok);

  // Unresolved R16 slot (teams not known yet) blocks saving.
  const unresolved = { ...resolvedR16Teams, [r16[0].id]: { t1: "TBD", t2: "TBD" } };
  check("Unresolved R16 slot (TBD teams) blocks validation",
    !validateBracketPick(actualPick, unresolved, MATCHES).ok);

  console.log("");
  if (failures) {
    console.error(`${failures} check(s) FAILED`);
    process.exit(1);
  } else {
    console.log("All Bracket League checks passed.");
    process.exit(0);
  }
})().catch(e => { console.error(e); process.exit(1); });
