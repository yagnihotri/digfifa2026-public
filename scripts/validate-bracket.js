#!/usr/bin/env node
/**
 * Validates the knockout bracket structure in shared/matches.json.
 * Run: node scripts/validate-bracket.js
 * Exits 0 if every check passes, 1 otherwise (suitable for CI).
 */
const path = require("path");
const matches = require(path.join(__dirname, "..", "shared", "matches.json"));

let failures = 0;
function check(label, cond) {
  if (cond) {
    console.log(`✓ ${label}`);
  } else {
    console.error(`✗ ${label}`);
    failures++;
  }
}

function setEq(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

const byId = {};
for (const m of matches) byId[m.id] = m;

// ── 1. Every match has officialMatchId ─────────────────────────────────────
const missingOfficialId = matches.filter(m => m.officialMatchId == null);
check(`Every match has officialMatchId (${matches.length} total)`, missingOfficialId.length === 0);
if (missingOfficialId.length) console.error("  Missing on:", missingOfficialId.map(m => m.id).join(", "));

// ── 2. No duplicate officialMatchId ─────────────────────────────────────────
const idCounts = {};
for (const m of matches) idCounts[m.officialMatchId] = (idCounts[m.officialMatchId] || 0) + 1;
const dupes = Object.entries(idCounts).filter(([, c]) => c > 1);
check("No duplicate officialMatchId", dupes.length === 0);
if (dupes.length) console.error("  Duplicates:", dupes.map(([id, c]) => `${id} (x${c})`).join(", "));

// ── 3/4. officialMatchId ranges per round ───────────────────────────────────
function checkRange(label, ms, expectedCount, lo, hi) {
  const ok =
    ms.length === expectedCount &&
    ms.every(m => m.officialMatchId >= lo && m.officialMatchId <= hi) &&
    new Set(ms.map(m => m.officialMatchId)).size === expectedCount;
  check(`${label} has ${expectedCount} matches with officialMatchId ${lo}-${hi}`, ok);
}
const KO_GROUPS = ["R32", "R16", "QF", "SF", "3RD", "FIN"];
checkRange("Group stage", matches.filter(m => !KO_GROUPS.includes(m.group)), 72, 1, 72);
checkRange("R32", matches.filter(m => m.group === "R32"), 16, 73, 88);
checkRange("R16", matches.filter(m => m.group === "R16"), 8, 89, 96);
checkRange("QF", matches.filter(m => m.group === "QF"), 4, 97, 100);
checkRange("SF", matches.filter(m => m.group === "SF"), 2, 101, 102);
checkRange("3RD", matches.filter(m => m.group === "3RD"), 1, 103, 103);
checkRange("FIN", matches.filter(m => m.group === "FIN"), 1, 104, 104);

// ── 5. R16 matches 95/96 wiring ─────────────────────────────────────────────
// Official R16 #95 = winners of the ARG-CPV and AUS-EGY R32 ties; #96 =
// winners of the SUI-ALG and COL-GHA ties. Those ties live on internal ids
// m103/m102 and m101/m104. (The R32 officialMatchId labels for 86/87/88 are
// still permuted pending the full knockout fix, so this checks by internal
// winner ref — which is exactly what resolveKnockoutTeams keys on.)
if (byId["m111"] && byId["m112"]) {
  const got95 = new Set([byId["m111"].team1, byId["m111"].team2]);
  const got96 = new Set([byId["m112"].team1, byId["m112"].team2]);
  check(
    "m111 (R16 #95) = winners of m103 (ARG-CPV) and m102 (AUS-EGY)",
    setEq(got95, new Set(["W103", "W102"]))
  );
  check(
    "m112 (R16 #96) = winners of m101 (SUI-ALG) and m104 (COL-GHA)",
    setEq(got96, new Set(["W101", "W104"]))
  );
} else {
  check("m111 and m112 exist", false);
}

// ── 6. No fixed third-place R32 slot remains ────────────────────────────────
const fixedThirdPlace = matches.filter(
  m => m.group === "R32" && [m.team1, m.team2].some(s => /^3[A-L]$/.test(s))
);
check(
  "No hardcoded fixed third-place slot remains in R32 (all use dynamic B3(...) pool codes)",
  fixedThirdPlace.length === 0
);
if (fixedThirdPlace.length) console.error("  Found fixed slots on:", fixedThirdPlace.map(m => m.id).join(", "));

const poolSlots = matches.filter(
  m => m.group === "R32" && [m.team1, m.team2].some(s => /^B3\([^)]+\)$/.test(s))
);
check("R32 has exactly 8 dynamic third-place pool slots", poolSlots.length === 8);

// ── 7. All W###/L### references point to valid existing internal match IDs ─
const refRe = /^[WL](\d+)$/;
const badRefs = [];
for (const m of matches) {
  for (const side of [m.team1, m.team2]) {
    const refMatch = refRe.exec(side);
    if (refMatch) {
      const refId = `m${refMatch[1]}`;
      if (!byId[refId]) badRefs.push(`${m.id}: references ${side} -> ${refId} (does not exist)`);
    }
  }
}
check("All W###/L### references point to valid existing internal match IDs", badRefs.length === 0);
badRefs.forEach(r => console.error("  " + r));

console.log("");
if (failures) {
  console.error(`${failures} check(s) FAILED`);
  process.exit(1);
} else {
  console.log(`All bracket validation checks passed (${matches.length} matches).`);
  process.exit(0);
}
