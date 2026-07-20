// ── BRACKET LEAGUE — pure logic ──
// Shared by the web app (copied to public/bracket.mjs at deploy time, see
// firebase.json predeploy hooks) and by node test scripts. No Firebase
// imports: match data, results, and a team-name resolver are all passed in,
// and the knockout structure is derived dynamically from the MATCHES array
// (never hardcoded match ids).

export const BRACKET_ROUND_POINTS = { R16: 25, QF: 50, SF: 75, FIN: 150 };
// 8×25 + 4×50 + 2×75 + 150 (3rd-place game intentionally excluded)
export const BRACKET_MAX_POINTS = 700;

// Raw bracket seed codes (e.g. "1D", "B3(B/E/F/I/J)", "W92", "L117") are
// never a valid bracket pick — only real, resolved team names are.
export const BRACKET_SEED_CODE_RE = /^([123][A-L]|B3\(.+\)|[WL]\d+)$/;

export function isRealTeamName(name) {
  return typeof name === "string" && name.length > 0 &&
    name !== "TBD" && !BRACKET_SEED_CODE_RE.test(name);
}

const byDate = (a, b) => new Date(a.date) - new Date(b.date);

export function getBracketRounds(matches) {
  return {
    r16: matches.filter(m => m.group === "R16").sort(byDate),
    qf:  matches.filter(m => m.group === "QF").sort(byDate),
    sf:  matches.filter(m => m.group === "SF").sort(byDate),
    fin: matches.find(m => m.group === "FIN") || null,
  };
}

// The bracket locks 30 minutes BEFORE the first Round of 16 kickoff
// (earliest by date — not by match id, since the schedule order can
// differ from the id order).
export const BRACKET_LOCK_LEAD_MS = 30 * 60 * 1000;

export function getBracketLockMatch(matches) {
  return getBracketRounds(matches).r16[0] || null;
}

export function getBracketLockTime(matches) {
  const m = getBracketLockMatch(matches);
  return m ? new Date(new Date(m.date).getTime() - BRACKET_LOCK_LEAD_MS) : null;
}

// The internal match ids feeding a knockout slot, parsed from its W## seed
// codes (e.g. QF "W105 vs W106" -> ["m105","m106"]).
export function feederMatchIds(match) {
  return [match.team1, match.team2]
    .map(code => /^W(\d+)$/.exec(code))
    .filter(Boolean)
    .map(hit => `m${hit[1]}`);
}

// Rounds ordered for TREE DISPLAY: kickoff order breaks bracket adjacency
// (e.g. QF #98 kicks off before #99 but sits on the other side of the
// draw), so walk down from the final instead — each round is ordered so a
// match's two feeders sit directly beside it in the previous column.
// Falls back to date order if the wiring is incomplete.
export function getBracketTreeOrder(matches) {
  const { r16, qf, sf, fin } = getBracketRounds(matches);
  if (!fin) return { r16, qf, sf, fin };
  const byId = {};
  for (const m of matches) byId[m.id] = m;
  const orderFromParents = (roundMatches, parents) => {
    const ordered = parents
      .flatMap(p => feederMatchIds(p))
      .map(id => byId[id])
      .filter(m => m && roundMatches.includes(m));
    return ordered.length === roundMatches.length ? ordered : roundMatches;
  };
  const sfOrdered = orderFromParents(sf, [fin]);
  const qfOrdered = orderFromParents(qf, sfOrdered);
  const r16Ordered = orderFromParents(r16, qfOrdered);
  return { r16: r16Ordered, qf: qfOrdered, sf: sfOrdered, fin };
}

const ROUND_KEYS = { R16: "r16Winners", QF: "qfWinners", SF: "sfWinners" };

// The team a bracket pick says wins a given match (champion for the final).
export function pickedWinnerFor(bracketPick, match) {
  if (!bracketPick || !match) return null;
  if (match.group === "FIN") return bracketPick.champion || null;
  const key = ROUND_KEYS[match.group];
  return key ? (bracketPick[key]?.[match.id] || null) : null;
}

// Default team-name resolver: names stored on the result doc, else the raw
// match data. The app passes its own resolver that also consults the
// resolved-bracket Firestore docs.
export function defaultTeamsOf(match, result) {
  return { t1: result?.team1 || match.team1, t2: result?.team2 || match.team2 };
}

// The team that actually won a knockout match, or null while undecided:
// admin advancing-override first, then score, then penalties. Returns null
// if the slot's real team names can't be resolved yet.
export function getActualWinner(matchId, allResults, matches, teamsOf = defaultTeamsOf) {
  const match = matches.find(m => m.id === matchId);
  const result = allResults?.[matchId];
  if (!match || !result) return null;
  const { t1, t2 } = teamsOf(match, result);
  if (!isRealTeamName(t1) || !isRealTeamName(t2)) return null;
  if (result.advancingOverride === t1) return t1;
  if (result.advancingOverride === t2) return t2;
  if (result.s1 === undefined || result.s2 === undefined) return null;
  if (result.s1 !== result.s2) return result.s1 > result.s2 ? t1 : t2;
  if (result.pen1 != null && result.pen2 != null && result.pen1 !== result.pen2) {
    return result.pen1 > result.pen2 ? t1 : t2;
  }
  return null;
}

// Bracket points for one match: full round value if the pick matches the
// actual winner, 0 otherwise (including "no result yet" — never a penalty).
export function bracketMatchPoints(bracketPick, match, allResults, matches, teamsOf = defaultTeamsOf) {
  const pts = BRACKET_ROUND_POINTS[match?.group];
  if (!pts || !bracketPick) return 0;
  const pick = pickedWinnerFor(bracketPick, match);
  const actual = getActualWinner(match.id, allResults, matches, teamsOf);
  return pick && actual && pick === actual ? pts : 0;
}

// One row per bracket match (R16 → final), with the pick, the actual winner
// (null while undecided), and whether it scored.
export function calcBracketBreakdown(bracketPick, allResults, matches, teamsOf = defaultTeamsOf) {
  const { r16, qf, sf, fin } = getBracketRounds(matches);
  const rows = [];
  for (const m of [...r16, ...qf, ...sf, ...(fin ? [fin] : [])]) {
    const pick = pickedWinnerFor(bracketPick, m);
    const actual = getActualWinner(m.id, allResults, matches, teamsOf);
    const pts = BRACKET_ROUND_POINTS[m.group];
    rows.push({ round: m.group, matchId: m.id, pick, actual, pts, hit: !!pick && !!actual && pick === actual });
  }
  return rows;
}

export function calcBracketPoints(bracketPick, allResults, matches, teamsOf = defaultTeamsOf) {
  if (!bracketPick) return 0;
  return calcBracketBreakdown(bracketPick, allResults, matches, teamsOf)
    .reduce((sum, r) => sum + (r.hit ? r.pts : 0), 0);
}

// Validates a COMPLETE bracket pick against the real bracket structure.
// resolvedR16Teams maps each R16 match id to its two real team names
// ({ matchId: { t1, t2 } }); every R16 slot must be resolved before a
// bracket can be saved. Path validation is structural: a QF winner must be
// one of the picked winners of the R16 matches feeding it, and so on up to
// the champion — so no eliminated team, seed code, or TBD can get through.
// Returns { ok, errors: [...] }.
// `partial: true` allows an incomplete bracket (missing picks are fine) while
// still rejecting genuinely inconsistent picks — a chosen winner that isn't a
// resolved team, isn't playing in that match, or doesn't come from the
// player's own picked feeder winners. This lets players save progress and
// finish later. `partial: false` (default) additionally requires every match
// and the champion to be filled in (a complete bracket).
export function validateBracketPick(bracketPick, resolvedR16Teams, matches, { partial = false } = {}) {
  const errors = [];
  const { r16, qf, sf, fin } = getBracketRounds(matches);
  const pick = bracketPick || {};
  const r16W = pick.r16Winners || {};
  const qfW = pick.qfWinners || {};
  const sfW = pick.sfWinners || {};

  for (const m of r16) {
    const w = r16W[m.id];
    if (!w) { if (!partial) errors.push(`Pick a winner for every Round of 16 match (${m.id} missing)`); continue; }
    if (!isRealTeamName(w)) { errors.push(`R16 ${m.id}: "${w}" is not a resolved team name`); continue; }
    const teams = resolvedR16Teams?.[m.id];
    if (!teams || !isRealTeamName(teams.t1) || !isRealTeamName(teams.t2)) {
      errors.push(`R16 ${m.id}: both teams aren't known yet`);
    } else if (w !== teams.t1 && w !== teams.t2) {
      errors.push(`R16 ${m.id}: "${w}" isn't playing in this match (${teams.t1} vs ${teams.t2})`);
    }
  }

  const checkRound = (roundMatches, winners, label, feederWinners) => {
    for (const m of roundMatches) {
      const w = winners[m.id];
      if (!w) { if (!partial) errors.push(`Pick a winner for every ${label} match (${m.id} missing)`); continue; }
      if (!isRealTeamName(w)) { errors.push(`${label} ${m.id}: "${w}" is not a resolved team name`); continue; }
      const candidates = feederMatchIds(m).map(id => feederWinners[id]).filter(Boolean);
      if (!candidates.includes(w) && (candidates.length > 0 || !partial)) {
        errors.push(`${label} ${m.id}: "${w}" doesn't come from your picked winners of ${feederMatchIds(m).join(" / ")}`);
      }
    }
  };
  checkRound(qf, qfW, "QF", r16W);
  checkRound(sf, sfW, "SF", qfW);

  if (!fin) {
    errors.push("No final match found in the schedule");
  } else if (!pick.champion) {
    if (!partial) errors.push("Pick a champion");
  } else if (!isRealTeamName(pick.champion)) {
    errors.push(`Champion "${pick.champion}" is not a resolved team name`);
  } else {
    const finalists = feederMatchIds(fin).map(id => sfW[id]).filter(Boolean);
    if (!finalists.includes(pick.champion) && (finalists.length > 0 || !partial)) {
      errors.push(`Champion "${pick.champion}" isn't one of your picked finalists`);
    }
  }

  return { ok: errors.length === 0, errors };
}
