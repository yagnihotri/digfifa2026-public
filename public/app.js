import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut as fbSignOut, onAuthStateChanged,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, sendPasswordResetEmail }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, deleteDoc, deleteField, collection,
  getDocs, onSnapshot, serverTimestamp, Timestamp }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { getFunctions, httpsCallable }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-functions.js";
import { geoOrthographic, geoPath, geoGraticule } from "https://cdn.jsdelivr.net/npm/d3-geo@3/+esm";
import { feature } from "https://cdn.jsdelivr.net/npm/topojson-client@3/+esm";
import { BRACKET_ROUND_POINTS, BRACKET_MAX_POINTS, getBracketRounds,
  getBracketTreeOrder, getBracketLockMatch, getBracketLockTime, getActualWinner,
  feederMatchIds, pickedWinnerFor, bracketMatchPoints, calcBracketPoints,
  calcBracketBreakdown, validateBracketPick, isRealTeamName } from "/bracket.mjs";

const firebaseConfig = {
  apiKey: "YOUR_FIREBASE_WEB_API_KEY",
  authDomain: "YOUR_PROJECT.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_PROJECT.firebasestorage.app",
  messagingSenderId: "YOUR_SENDER_ID",
  appId: "YOUR_FIREBASE_APP_ID",
  measurementId: "YOUR_MEASUREMENT_ID"
};
// Super admin: always admin, and the only account that can grant/revoke
// the admin role (via the setPlayerRole Cloud Function). Regular admin
// status comes from players/{uid}.role === 'admin'.
const SUPER_ADMIN_EMAIL = "admin@example.com";
const LOCK_HOURS = 0.5; // picks lock 30 minutes before kickoff
const KO_GROUPS = ["R32","R16","QF","SF","3RD","FIN"];

// Every knockout round can run to extra time and a penalty shoot-out, so all
// of them use the same scoring as Round of 32: a regulation & extra-time score,
// a penalty-shootout score (once the pick is a draw), and a standalone "who
// advances" pick worth a +25 winner bonus.
function isKoScored(group) { return KO_GROUPS.includes(group); }

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const fns = getFunctions(app);

// ── MATCH DATA ──
// Single source of truth lives in shared/matches.json (copied to public/
// at deploy time, see firebase.json predeploy hooks).
const MATCHES = await fetch("/matches.json").then(r => r.json());

const FLAGS = {
  "Mexico":"🇲🇽","South Africa":"🇿🇦","Korea Republic":"🇰🇷","Czechia":"🇨🇿",
  "Canada":"🇨🇦","Qatar":"🇶🇦","Switzerland":"🇨🇭","Bosnia and Herzegovina":"🇧🇦",
  "Brazil":"🇧🇷","Morocco":"🇲🇦","Haiti":"🇭🇹","Scotland":"🏴󠁧󠁢󠁳󠁣󠁴󠁿",
  "USA":"🇺🇸","Paraguay":"🇵🇾","Australia":"🇦🇺","Turkey":"🇹🇷",
  "Germany":"🇩🇪","Curacao":"🇨🇼","Cote d'Ivoire":"🇨🇮","Ecuador":"🇪🇨",
  "Netherlands":"🇳🇱","Japan":"🇯🇵","Tunisia":"🇹🇳","Sweden":"🇸🇪",
  "Belgium":"🇧🇪","Egypt":"🇪🇬","IR Iran":"🇮🇷","New Zealand":"🇳🇿",
  "Spain":"🇪🇸","Saudi Arabia":"🇸🇦","Cabo Verde":"🇨🇻","Uruguay":"🇺🇾",
  "France":"🇫🇷","Senegal":"🇸🇳","Norway":"🇳🇴","Iraq":"🇮🇶",
  "Argentina":"🇦🇷","Algeria":"🇩🇿","Austria":"🇦🇹","Jordan":"🇯🇴",
  "Portugal":"🇵🇹","Uzbekistan":"🇺🇿","Colombia":"🇨🇴","DR Congo":"🇨🇩",
  "England":"🏴󠁧󠁢󠁥󠁮󠁧󠁿","Croatia":"🇭🇷","Ghana":"🇬🇭","Panama":"🇵🇦"
};

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

function teamFlag(name, right=false) {
  const f = FLAGS[name];
  if (!f) return name;
  return right ? `${name} ${f}` : `${f} ${name}`;
}

// Same flat weights for every match — group stage and every knockout round
// alike. (No round multiplier: a Final score prediction is worth the same
// as a group-stage one.) Knockout penalty-shootout predictions reuse this
// exact same table — see calcPenaltyBreakdown() below.
const SCORE_WEIGHTS = {
  group: {s1:10,s2:10,gd:15,result:10,draw:10},
};

function getWeights(group) {
  return SCORE_WEIGHTS.group;
}

// Returns an array of { label, pts, hit } rows for a pick vs a result.
function calcPointsBreakdown(pred, result, group, t1Name, t2Name) {
  const rows = [];
  if (!result || result.s1 === undefined || result.s2 === undefined) return rows;
  if (!pred || pred.s1 === undefined || pred.s2 === undefined) return rows;
  const w = getWeights(group);
  const ps1=parseInt(pred.s1), ps2=parseInt(pred.s2);
  const rs1=parseInt(result.s1), rs2=parseInt(result.s2);
  if (isNaN(ps1)||isNaN(ps2)||isNaN(rs1)||isNaN(rs2)) return rows;

  rows.push({ label:`${t1Name||'Team 1'} score (${ps1})`, pts:w.s1, hit: ps1===rs1 });
  rows.push({ label:`${t2Name||'Team 2'} score (${ps2})`, pts:w.s2, hit: ps2===rs2 });
  rows.push({ label:`Goal difference (${ps1-ps2>0?'+':''}${ps1-ps2})`, pts:w.gd, hit:(ps1-ps2)===(rs1-rs2) });
  const pres=ps1>ps2?1:ps1<ps2?-1:0;
  const rres=rs1>rs2?1:rs1<rs2?-1:0;
  if (pres===0) {
    rows.push({ label:'Draw predicted', pts:w.draw, hit: pres===rres });
  } else {
    rows.push({ label:`Result (${pres===1?'win '+(t1Name||'team 1'):'win '+(t2Name||'team 2')})`, pts:w.result, hit: pres===rres });
  }
  return rows;
}

function calcPoints(pred, result, group) {
  return calcPointsBreakdown(pred, result, group)
    .reduce((sum, r) => sum + (r.hit ? r.pts : 0), 0);
}

// ── ROUND OF 32: PENALTY-SHOOTOUT SCORE + WINNER PICK ──
// R32 lets a player additionally predict (a) the penalty-shootout score —
// only meaningful once they've predicted a draw, since the lock-in score
// pick is what regulation/extra time ends on — and (b) a standalone "who
// advances" pick, decoupled from the score (a knockout game can flip on
// penalties regardless of what score someone predicted).

// Resolves the two real team names for a match slot — preferring a saved
// result's team names, then the per-match resolved-bracket doc, then the
// flat seed-code map, then the raw (possibly still-a-seed-code) match data.
// `result` may be omitted (e.g. while a prediction is still open).
function resolveMatchTeamNames(m, result) {
  const rmt = resolvedMatchTeams[m.id];
  const t1 = displayTeam(result?.team1 || rmt?.team1 || resolvedTeams[m.team1] || m.team1);
  const t2 = displayTeam(result?.team2 || rmt?.team2 || resolvedTeams[m.team2] || m.team2);
  return { t1, t2 };
}

// The team that actually advanced a knockout match: an admin-set override
// takes priority (for when the auto-derived result is wrong or can't be
// determined), then whoever scored more, then the penalty-shootout winner
// if full time ended level. Returns null if the match isn't decided yet
// (e.g. a draw with no penalty score entered, and no override set).
function actualAdvancingTeam(result, t1Name, t2Name) {
  if (result?.advancingOverride === t1Name) return t1Name;
  if (result?.advancingOverride === t2Name) return t2Name;
  if (!result || result.s1 === undefined || result.s2 === undefined) return null;
  if (result.s1 !== result.s2) return result.s1 > result.s2 ? t1Name : t2Name;
  if (result.pen1 != null && result.pen2 != null && result.pen1 !== result.pen2) {
    return result.pen1 > result.pen2 ? t1Name : t2Name;
  }
  return null;
}

// Who the player's OWN picks say advances: derived from their predicted
// score whenever it's decisive, or their predicted penalty score whenever
// that's decisive, so a player can never pick a team that contradicts their
// own score/penalty prediction. Manual picking (`interactive: true`) only
// opens up once a penalty score has actually been entered AND it's tied —
// a drawn score with no penalty pick yet is "not decided yet," not "free
// choice," so the tabs stay locked (and unlit) until then.
function resolveAdvancingPick(pred, t1Name, t2Name) {
  if (!pred || pred.s1 === undefined || pred.s2 === undefined) {
    return { team: null, interactive: false };
  }
  if (pred.s1 !== pred.s2) {
    return { team: pred.s1 > pred.s2 ? t1Name : t2Name, interactive: false };
  }
  // Predicted a draw — no penalty pick yet, so it's undecided, not free choice.
  if (pred.pen1 == null || pred.pen2 == null) {
    return { team: null, interactive: false };
  }
  if (pred.pen1 !== pred.pen2) {
    return { team: pred.pen1 > pred.pen2 ? t1Name : t2Name, interactive: false };
  }
  // Predicted draw AND a tied predicted penalty score — genuinely ambiguous.
  return { team: pred.adv ?? null, interactive: true };
}

// Penalty-shootout score points: same flat weights as a group-stage match
// (10/10/15/10, max 45) — "same as for group games" — applied to the
// predicted vs. actual penalty score instead of the regulation score. Only
// scored when the player's final predicted regulation score was a draw
// (penalty inputs are disabled otherwise) and an actual shootout happened.
function calcPenaltyBreakdown(pred, result, t1Name, t2Name) {
  if (!pred || pred.s1 === undefined || pred.s2 === undefined || pred.s1 !== pred.s2) return []; // didn't predict a draw — no shootout pick applies
  const penPred = { s1: pred.pen1, s2: pred.pen2 };
  const penResult = { s1: result?.pen1, s2: result?.pen2 };
  return calcPointsBreakdown(penPred, penResult, 'group', `${t1Name} pens`, `${t2Name} pens`);
}

function calcPenaltyPoints(pred, result, t1Name, t2Name) {
  return calcPenaltyBreakdown(pred, result, t1Name, t2Name)
    .reduce((sum, r) => sum + (r.hit ? r.pts : 0), 0);
}

// "Who advances" bonus by knockout round. Later rounds escalate — correctly
// sending a team to the semi-finals (QF pick) is 50, to the final (SF pick) is
// 100, and picking the champion (FIN pick) is 150; the third-place game is 125;
// R32/R16 stay 25.
const KO_WINNER_BONUS = { R32: 25, R16: 25, QF: 50, SF: 100, "3RD": 125, FIN: 150 };
function winnerBonusFor(group) { return KO_WINNER_BONUS[group] ?? 25; }

// The round's advancing bonus if the player's (derived or manually-picked)
// advancing team matches the actual winner — i.e. correctly predicting that
// team reaches the next round.
function calcWinnerBonus(pred, result, t1Name, t2Name, group) {
  const { team } = resolveAdvancingPick(pred, t1Name, t2Name);
  if (!team) return 0;
  const actual = actualAdvancingTeam(result, t1Name, t2Name);
  return actual && team === actual ? winnerBonusFor(group) : 0;
}

// Total points for a match, including R32's penalty-score and winner-pick
// bonuses on top of the regular regulation-time score points. Every
// leaderboard/points-pill call site should use this instead of calcPoints
// directly so the R32 bonuses are never missed.
function calcTotalPoints(pred, result, m) {
  let total = calcPoints(pred, result, m.group);
  if (isKoScored(m.group) && result) {
    const { t1, t2 } = resolveMatchTeamNames(m, result);
    total += calcPenaltyPoints(pred, result, t1, t2) + calcWinnerBonus(pred, result, t1, t2, m.group);
  }
  return total;
}

// ── STATE ──
let currentUser = null;
let playerData = null;
let isAdmin = false;
let allResults = {};
let allPredictions = {};
let overrides = {};
let allPlayers = {};
let resolvedTeams = {};
let resolvedMatchTeams = {};
let bracketConfig = null;   // meta/bracketConfig (admin-maintained lock config)
let myBracketSaved = null;  // my saved bracketPicks/{uid} doc (live snapshot)
let bracketDraft = null;    // in-progress (unsaved) bracket edits
// Admin-only: when set, the "My Bracket" builder edits THIS player's bracket
// (writes bracketPicks/{uid}) instead of the admin's own. adminBracketDraft is
// that player's separate in-progress edit so the admin's own draft is untouched.
let adminBracketTargetUid = null;
let adminBracketDraft = null;
let bracketSaving = false;
let bracketView = 'mine';   // 'mine' | 'all' | 'leaderboard' | 'rules' — Bracket tab sub-view
let allPicksRound = 'R16';  // All Picks tab: round filter — 'all' | 'R16' | 'QF' | 'SF' | 'FIN' (defaults to the round in play)
let allPicksExpanded = {};  // All Picks tab: which match rows are expanded, by match id

// Raw bracket seed codes (e.g. "1D", "2F", "B3(B/E/F/I/J)", "W92", "L117")
// leak through to display whenever a slot isn't resolvable yet — show the
// neutral "TBD" official broadcasts use instead of the internal code.
const SEED_CODE_RE = /^([123][A-L]|B3\(.+\)|[WL]\d+)$/;
function displayTeam(name) {
  return SEED_CODE_RE.test(name) ? "TBD" : name;
}
let unsubs = [];
let showPast = false;               // earlier matches collapsed by default in ALL view
let activePhase = "R16";           // default; refined to first open round in initApp

const PHASE_RAIL = [
  { key: "R32",    label: "R32" },
  { key: "R16",    label: "R16" },
  { key: "QF",     label: "QF" },
  { key: "SF",     label: "SF" },
  { key: "3RD",    label: "3RD" },
  { key: "FIN",    label: "FINAL" },
];
const GROUP_STAGE_GROUPS = new Set(["A","B","C","D","E","F","G","H","I","J","K","L"]);

window.filterPhase = function(key, btn) {
  activePhase = key;
  document.querySelectorAll(".dig-group-rail-btn").forEach(b => b.classList.remove("active"));
  if (btn) btn.classList.add("active");
  showPast = false;
  renderMatches();
};

// The phase the Predict tab opens on: the earliest round still open for picks
// (nothing locked yet). Group stage and R32 are locked by now, so this lands
// on Round of 16 today and advances to QF/SF/final as each round opens. Falls
// back to the last phase once every match has locked.
function firstOpenPhase() {
  for (const p of PHASE_RAIL) {
    const inPhase = MATCHES.filter(m =>
      p.key === "groups" ? GROUP_STAGE_GROUPS.has(m.group) : m.group === p.key);
    if (inPhase.some(m => msUntilLock(m) > 0)) return p.key;
  }
  return PHASE_RAIL[PHASE_RAIL.length - 1].key;
}

function initGroupRail() {
  const rail = document.getElementById("group-rail");
  if (!rail) return;
  rail.innerHTML = PHASE_RAIL.map(p =>
    `<button class="dig-group-rail-btn${p.key === activePhase ? " active" : ""}" onclick="filterPhase('${p.key}',this)">${p.label}</button>`
  ).join("");
}
let pendingEdits = {};              // matchId -> {s1,s2} selections not yet saved (survive re-renders)
let autoSaveTimers = {};            // matchId -> debounce timer
let savingMatches = new Set();      // matchIds currently being written
let predsCache = null;              // { players, preds, fetchedAt } shared by Standings + Picks
let countdownTicker = null;

const PREDS_CACHE_TTL = 2 * 60 * 1000;

function isLocked(match) {
  return msUntilLock(match) <= 0;
}
// Kickoff cutoff for admin overrides: admins may fix picks up until a match
// actually kicks off (a 3h window past the player lock), but not after — so a
// pick can never be changed once the result starts to be known.
function beforeKickoff(match) { return Date.now() < new Date(match.date).getTime(); }
function msUntilLock(match) {
  const kickoff = new Date(match.date);
  const cutoff = kickoff.getTime() - LOCK_HOURS * 3600 * 1000;
  return cutoff - Date.now();
}
function lockCountdownText(match) {
  const ms = msUntilLock(match);
  if (ms <= 0) return null;
  if (ms > 48 * 3600 * 1000) return null; // only show within 48h
  const mins = Math.floor(ms / 60000);
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  if (d > 0) return `LOCKS IN ${d}D ${h}H`;
  if (h > 0) return `LOCKS IN ${h}H ${String(m).padStart(2,'0')}M`;
  return `LOCKS IN ${m}M`;
}
function isFinishedTime(match) {
  // a match is "in the past" once kickoff + 3h has gone by
  return new Date(match.date).getTime() + 3 * 3600 * 1000 < Date.now();
}

// Match times are stored as UTC and displayed/grouped in the VIEWER'S OWN
// local timezone — resolved from the browser — so everyone sees kickoff
// times on their own clock wherever they open the app. (Match data is
// timezone-agnostic UTC; only display is affected. Pick lock times are
// computed from the UTC match.date, so they're identical for everyone.)
const DISPLAY_TZ = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; }
  catch { return undefined; }
})();

function formatDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString("en-GB",{day:"2-digit",month:"short",timeZone:DISPLAY_TZ}) + " " +
    d.toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit",timeZone:DISPLAY_TZ});
}
function formatDateHeading(iso) {
  return new Date(iso).toLocaleDateString("en-GB",{weekday:"short",day:"numeric",month:"long",year:"numeric",timeZone:DISPLAY_TZ});
}
// Day key in the viewer's local timezone (YYYY-MM-DD) — used to group match
// cards under the correct date header for wherever they are.
function localDayKey(iso) {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: DISPLAY_TZ }); // en-CA gives YYYY-MM-DD
}

let worldGeoData = null;
async function loadWorldData() {
  if (worldGeoData) return worldGeoData;
  const res = await fetch("https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json");
  worldGeoData = await res.json();
  return worldGeoData;
}

function toast(msg, type="info", dur=3000) {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.innerHTML = (type==="success"?"✓ ":type==="error"?"✗ ":"") + msg;
  document.getElementById("toast-container").appendChild(el);
  setTimeout(()=>el.remove(), dur);
}

// ── STYLED CONFIRM (replaces native confirm()) ──
let confirmResolve = null;
function showConfirm(message, okLabel = "Confirm", danger = true) {
  return new Promise(resolve => {
    confirmResolve = resolve;
    document.getElementById("confirm-msg").textContent = message;
    const ok = document.getElementById("confirm-ok");
    ok.textContent = okLabel;
    ok.className = danger ? "btn btn-danger" : "btn btn-primary";
    document.getElementById("confirm-overlay").classList.add("open");
  });
}
window.confirmAnswer = function(v) {
  document.getElementById("confirm-overlay").classList.remove("open");
  if (confirmResolve) { confirmResolve(v); confirmResolve = null; }
};

function showScreen(name) {
  ["screen-login","screen-register","screen-app"].forEach(s=>{
    document.getElementById(s).style.display = s===name ? "flex" : "none";
    if (s==="screen-app" && s===name) document.getElementById(s).style.display="block";
  });
}

function showPage(name) {
  ["dashboard","predictions","bracket","standings","picks","admin"].forEach(p=>{
    document.getElementById(`page-${p}`).classList.toggle("active", p===name);
    const tab = document.getElementById(`tab-${p}`);
    if(tab) tab.classList.toggle("active", p===name);
  });
  if (name==="dashboard") loadDashboard();
  if (name==="bracket") loadBracket();
  if (name==="standings") loadStandings();
  if (name==="picks") loadPicks();
  if (name==="admin" && isAdmin) loadAdminPanel();
}

window.signInWithGoogle = async function() {
  try {
    const provider = new GoogleAuthProvider();
    await signInWithPopup(auth, provider);
  } catch(e) { toast("Sign-in failed: " + e.message, "error"); }
};

function authErrMsg(e) {
  const map = {
    'auth/invalid-email': 'Invalid email address.',
    'auth/user-not-found': 'No account found with this email.',
    'auth/wrong-password': 'Incorrect password.',
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/email-already-in-use': 'An account with this email already exists.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/too-many-requests': 'Too many attempts. Please try again later.',
  };
  return map[e.code] || e.message.replace('Firebase: ', '').replace(/\s*\(auth\/[^)]+\)\.?$/, '').trim();
}

window.signInWithEmail = async function() {
  const email = document.getElementById("login-email").value.trim();
  const password = document.getElementById("login-password").value;
  const errEl = document.getElementById("login-err");
  errEl.style.display = "none";
  if (!email || !password) { errEl.textContent = "Please enter your email and password."; errEl.style.display = "block"; return; }
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch(e) { errEl.textContent = authErrMsg(e); errEl.style.display = "block"; }
};

window.createEmailAccount = async function() {
  const email = document.getElementById("login-email").value.trim();
  const password = document.getElementById("login-password").value;
  const errEl = document.getElementById("login-err");
  errEl.style.display = "none";
  if (!email || !password) { errEl.textContent = "Please enter an email and password."; errEl.style.display = "block"; return; }
  if (password.length < 6) { errEl.textContent = "Password must be at least 6 characters."; errEl.style.display = "block"; return; }
  try {
    await createUserWithEmailAndPassword(auth, email, password);
  } catch(e) { errEl.textContent = authErrMsg(e); errEl.style.display = "block"; }
};

window.resetPassword = async function() {
  const email = document.getElementById("login-email").value.trim();
  const errEl = document.getElementById("login-err");
  errEl.style.display = "none";
  if (!email) {
    errEl.textContent = "Enter your email address above, then tap “Forgot password?” again.";
    errEl.style.display = "block";
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    toast("Password reset email sent — check your inbox", "success", 5000);
  } catch(e) { errEl.textContent = authErrMsg(e); errEl.style.display = "block"; }
};

window.signOut = async function() {
  unsubs.forEach(u=>u());
  unsubs=[];
  if (countdownTicker) { clearInterval(countdownTicker); countdownTicker = null; }
  pendingEdits = {}; predsCache = null;
  bracketConfig = null; myBracketSaved = null; bracketDraft = null;
  await fbSignOut(auth);
  currentUser=null; playerData=null; isAdmin=false;
  showScreen("screen-login");
};

function isSuperAdmin() {
  return currentUser?.email === SUPER_ADMIN_EMAIL;
}
function computeIsAdmin() {
  return isSuperAdmin() || playerData?.role === "admin";
}

onAuthStateChanged(auth, async user => {
  if (!user) { showScreen("screen-login"); return; }
  currentUser = user;
  const pRef = doc(db, "players", user.uid);
  const pSnap = await getDoc(pRef);
  if (!pSnap.exists()) {
    document.getElementById("reg-email-display").value = user.email;
    document.getElementById("reg-name").value = user.displayName || "";
    showScreen("screen-register");
    return;
  }
  playerData = pSnap.data();
  isAdmin = computeIsAdmin();
  await initApp();
});

window.registerPlayer = async function() {
  const name = document.getElementById("reg-name").value.trim();
  const errEl = document.getElementById("reg-error");
  errEl.style.display="none";
  if (!name || name.length < 2) { errEl.textContent="Please enter a display name (min 2 chars)"; errEl.style.display="block"; return; }
  if (/[<>]/.test(name)) { errEl.textContent="Display name can't contain < or > characters"; errEl.style.display="block"; return; }
  try {
    await setDoc(doc(db, "players", currentUser.uid), {
      name, email: currentUser.email,
      photoURL: currentUser.photoURL || null,
      paymentStatus: 'unpaid',
      role: 'player',
      joinedAt: serverTimestamp()
    });
    playerData = { name, email: currentUser.email };
    isAdmin = computeIsAdmin();
    await initApp();
  } catch(e) { errEl.textContent="Error: "+e.message; errEl.style.display="block"; }
};

async function initApp() {
  showScreen("screen-app");
  document.getElementById("hdr-name").textContent = playerData.name;
  const av = document.getElementById("hdr-avatar");
  av.title = playerData.name;
  if (playerData.photoURL || currentUser.photoURL) {
    av.innerHTML = `<img src="${playerData.photoURL||currentUser.photoURL}" onerror="this.parentNode.textContent='${playerData.name[0].toUpperCase()}'">`;
  } else {
    av.textContent = playerData.name[0].toUpperCase();
  }
  if (isAdmin) {
    document.getElementById("hdr-admin-badge").style.display="inline";
    document.getElementById("tab-admin").style.display="flex";
    document.getElementById("page-admin").style.display="block";
  }

  // Listener errors are otherwise silent: if a snapshot never delivers,
  // dependent state (e.g. allResults) stays empty and every score renders
  // as 0 with no indication anything's wrong. Surface it and retry once.
  function onSyncError(label, retry) {
    return (err) => {
      console.error(`[sync] ${label} listener failed:`, err);
      toast(`Sync error (${label}) — retrying…`, "error", 5000);
      setTimeout(retry, 3000);
    };
  }

  function watchResults() {
    return onSnapshot(collection(db,"results"), snap=>{
      allResults={};
      snap.forEach(d=>{ allResults[d.id]=d.data(); });
      renderMatches();
      renderStandingsIfVisible();
      renderPicksIfVisible();
      renderBracketIfVisible();
      renderDashboardIfVisible();
      updateHeaderStats();
    }, onSyncError("results", () => { unsubs.push(watchResults()); }));
  }
  unsubs.push(watchResults());

  // My own bracket pick + the admin-maintained bracket lock config stay
  // live so the Bracket tab reflects saves/lock changes immediately.
  function watchMyBracket() {
    return onSnapshot(doc(db,"bracketPicks",currentUser.uid), snap=>{
      myBracketSaved = snap.exists() ? snap.data() : null;
      if (predsCache && myBracketSaved) predsCache.bracketPicks[currentUser.uid] = myBracketSaved;
      renderBracketIfVisible();
      renderDashboardIfVisible();
    }, (err) => {
      // permission-denied here means the bracketPicks Firestore rules
      // aren't deployed yet — not a transient sync failure. Stay quiet and
      // retry slowly so the listener comes alive once the rules land,
      // without the 3s error-toast loop the other listeners use.
      if (err.code === "permission-denied") {
        console.warn("[bracket] bracketPicks read denied — Firestore rules not deployed yet? Retrying in 60s.");
        myBracketSaved = null;
        setTimeout(() => { unsubs.push(watchMyBracket()); }, 60000);
        return;
      }
      onSyncError("bracket", () => { unsubs.push(watchMyBracket()); })(err);
    });
  }
  unsubs.push(watchMyBracket());

  function watchBracketConfig() {
    return onSnapshot(doc(db,"meta","bracketConfig"), snap=>{
      bracketConfig = snap.exists() ? snap.data() : null;
      renderBracketIfVisible();
    }, onSyncError("bracketConfig", () => { unsubs.push(watchBracketConfig()); }));
  }
  unsubs.push(watchBracketConfig());

  function watchMyPredictions() {
    return onSnapshot(collection(db,`predictions_${currentUser.uid}`), snap=>{
      allPredictions={};
      snap.forEach(d=>{ allPredictions[d.id]=d.data(); });
      // Clear pending edits that now match what's saved
      for (const mid of Object.keys(pendingEdits)) {
        const p = allPredictions[mid], pe = pendingEdits[mid];
        if (p && pe && p.s1 === pe.s1 && p.s2 === pe.s2) delete pendingEdits[mid];
      }
      renderMatches();
      renderDashboardIfVisible();
    }, onSyncError("predictions", () => { unsubs.push(watchMyPredictions()); }));
  }
  unsubs.push(watchMyPredictions());

  function watchOverrides() {
    return onSnapshot(collection(db,"overrides"), snap=>{
      overrides={};
      snap.forEach(d=>{ overrides[d.id]=d.data(); });
      renderMatches();
    }, onSyncError("overrides", () => { unsubs.push(watchOverrides()); }));
  }
  unsubs.push(watchOverrides());

  function watchResolvedTeams() {
    return onSnapshot(doc(db,"meta","resolvedTeams"), snap=>{
      resolvedTeams = snap.exists() ? snap.data() : {};
      renderMatches();
      renderBracketIfVisible();
    }, onSyncError("resolvedTeams", () => { unsubs.push(watchResolvedTeams()); }));
  }
  unsubs.push(watchResolvedTeams());

  function watchResolvedMatchTeams() {
    return onSnapshot(collection(db,"resolvedTeams"), snap=>{
      resolvedMatchTeams = {};
      snap.forEach(d=>{ resolvedMatchTeams[d.id]=d.data(); });
      renderMatches();
      renderBracketIfVisible();
    }, onSyncError("resolvedMatchTeams", () => { unsubs.push(watchResolvedMatchTeams()); }));
  }
  unsubs.push(watchResolvedMatchTeams());

  // Refresh lock countdowns every minute (re-render is safe: in-progress
  // selections live in pendingEdits and survive the rebuild)
  if (!countdownTicker) {
    countdownTicker = setInterval(() => {
      if (document.getElementById("page-predictions")?.classList.contains("active")) renderMatches();
    }, 60000);
  }

  activePhase = firstOpenPhase();
  initGroupRail();
  updateHeaderStats();
  showPage("dashboard");
}

window.togglePast = function() {
  showPast = !showPast;
  renderMatches();
};

function buildMatchCard(m) {
  const locked = isLocked(m);
  const overrideKey = currentUser.uid + "_" + m.id;
  const hasOverride = overrides[overrideKey]?.open;
  const canEdit = !locked || hasOverride || (isAdmin && beforeKickoff(m));
  const result = allResults[m.id];
  const pred = allPredictions[m.id];
  const hasResult = result && result.s1 !== undefined && result.s1 !== "";
  const saved = pred?.s1 !== undefined && pred?.s2 !== undefined;
  const pending = pendingEdits[m.id];
  const isSaving = savingMatches.has(m.id);

  // A match is "live" from kickoff until its expected end (mirrors the
  // backend's expectedDuration); the RESULT label is held back for a further
  // 5 min grace period after that so the UI says LIVE right up until the
  // score is expected to actually land, instead of flipping early.
  const kickoffMs = new Date(m.date).getTime();
  const durationMs = (KO_GROUPS.includes(m.group) ? 3.5 : 2.5) * 3600 * 1000;
  const liveUntilMs = kickoffMs + durationMs + 5 * 60 * 1000;
  const nowMs = Date.now();
  const isLive = nowMs >= kickoffMs && nowMs < liveUntilMs;

  let statusHtml;
  // Status label reflects the match's real lock state, not this viewer's
  // edit permission — an admin (or override) can still edit a locked match,
  // but the chip should say LOCKED just like it does on the Picks tab,
  // instead of misleadingly showing OPEN because they personally can edit.
  const countdown = !hasResult && !locked ? lockCountdownText(m) : null;
  if (isLive) {
    statusHtml = '<span class="dig-chip-status live"><span class="dot"></span>🔴 LIVE</span>';
  } else if (hasResult) {
    statusHtml = `<span class="dig-chip-status result"><span class="dot"></span>✓ RESULT</span>`;
  } else if (locked) {
    statusHtml = '<span class="dig-chip-status locked"><span class="dot"></span>LOCKED</span>';
  } else if (countdown) {
    statusHtml = `<span class="dig-chip-status closing"><span class="dot"></span>${countdown}</span>`;
  } else {
    statusHtml = '<span class="dig-chip-status open"><span class="dot"></span>OPEN</span>';
  }

  const { t1: t1Name, t2: t2Name } = resolveMatchTeamNames(m, result);
  const f1 = FLAGS[t1Name] || '';
  const f2 = FLAGS[t2Name] || '';

  const pensHtml = (hasResult && result.pen1 != null && result.pen2 != null)
    ? `<span class="dig-pens">${result.pen1}–${result.pen2} pens</span>` : '';

  let scoreCol;
  if (hasResult) {
    scoreCol = `<div class="dig-wheels"><span class="dig-score-static">${result.s1}</span><span class="dig-wheel-dash">–</span><span class="dig-score-static">${result.s2}</span>${pensHtml}</div>`;
  } else if (canEdit) {
    // Pending (unsaved) selections win over saved values; otherwise show the
    // saved pick; otherwise show a blank "–" placeholder (never a default 0).
    // pendingEdits may hold only pen1/pen2 (from the penalty pick) with no
    // s1/s2 of its own — check the field specifically, not just truthiness
    // of the pending object, or the regulation score appears to reset.
    const v1 = pending?.s1 !== undefined ? pending.s1 : (saved ? pred.s1 : null);
    const v2 = pending?.s2 !== undefined ? pending.s2 : (saved ? pred.s2 : null);
    // R32 picks can run to extra time, so label what the regulation score
    // boxes actually represent (vs. the separate penalty-shootout boxes).
    const regLabel = isKoScored(m.group) ? '<div class="dig-r32-reg-label">Regulation &amp; Extra Time Score</div>' : '';
    scoreCol = '<div class="dig-score-area">' + regLabel + '<div class="dig-selects">' + digSelectHtml(m.id,'s1',v1) + '<span class="dig-wheel-dash">–</span>' + digSelectHtml(m.id,'s2',v2) + '</div></div>';
  } else if (saved) {
    scoreCol = `<div class="dig-wheels"><span class="dig-score-static">${pred.s1}</span><span class="dig-wheel-dash">–</span><span class="dig-score-static">${pred.s2}</span></div>`;
  } else {
    scoreCol = '<div class="dig-wheels" style="color:var(--text3);font-family:var(--font-m);font-size:11px;letter-spacing:1px">— NO PICK —</div>';
  }

  // Round of 32 only: "who advances" is derived from the score/penalty pick
  // whenever it's decisive (so a player can never pick a team that
  // contradicts their own prediction) — manual buttons only appear when the
  // predicted score is a draw and no decisive penalty score has been picked
  // yet — plus a penalty-shootout score pick that's only enabled once the
  // player's saved score is a draw.
  let r32Col = '';
  if (isKoScored(m.group) && t1Name !== 'TBD' && t2Name !== 'TBD') {
    const { team: effectiveAdv, interactive: advInteractive } = resolveAdvancingPick(pred, t1Name, t2Name);
    const advPick = pred?.adv;
    let advHtml = '';
    if (hasResult) {
      if (effectiveAdv) {
        const actualAdv = actualAdvancingTeam(result, t1Name, t2Name);
        const correctness = actualAdv ? (effectiveAdv === actualAdv ? 'correct' : 'wrong') : null;
        advHtml = renderAdvTabs(m.id, t1Name, t2Name, effectiveAdv, false, false, correctness);
      }
    } else if (canEdit && saved && advInteractive) {
      advHtml = renderAdvTabs(m.id, t1Name, t2Name, advPick ?? null, true, isSaving, null);
    } else if (saved && effectiveAdv) {
      advHtml = renderAdvTabs(m.id, t1Name, t2Name, effectiveAdv, false, false, null);
    }

    let penHtml = '';
    if (hasResult) {
      if (pred?.pen1 !== undefined && result.pen1 != null) {
        penHtml = `<div class="dig-pen-result">Penalty pick: ${pred.pen1}–${pred.pen2}</div>`;
      }
    } else if (canEdit) {
      // Penalty boxes are ALWAYS shown for an editable R32 card, but stay
      // deactivated until the currently-chosen regulation score (pending
      // edit if any, else the saved pick) is a draw. A non-draw clears any
      // in-progress penalty values so nothing stale lingers behind.
      const cs1 = pending?.s1 !== undefined ? pending.s1 : (saved ? pred.s1 : null);
      const cs2 = pending?.s2 !== undefined ? pending.s2 : (saved ? pred.s2 : null);
      const isDrawPick = cs1 !== null && cs2 !== null && cs1 === cs2;
      const penDisabled = !isDrawPick;
      const pv1 = penDisabled ? null : (pending?.pen1 !== undefined ? pending.pen1 : pred?.pen1 ?? null);
      const pv2 = penDisabled ? null : (pending?.pen2 !== undefined ? pending.pen2 : pred?.pen2 ?? null);
      penHtml = `<div class="dig-pen-row${penDisabled?' is-disabled':''}">
        <span class="dig-adv-label">PENALTY</span>
        <div class="dig-selects">
          ${digPenSelectHtml(m.id,'pen1',pv1,penDisabled)}<span class="dig-wheel-dash">–</span>${digPenSelectHtml(m.id,'pen2',pv2,penDisabled)}
        </div>
      </div>`;
    } else if (saved && pred?.pen1 !== undefined) {
      penHtml = `<div class="dig-pen-result">Penalty pick: ${pred.pen1}–${pred.pen2}</div>`;
    }

    r32Col = `<div class="dig-r32-extras">${penHtml}${advHtml}</div>`;
  }

  let footHtml = '';
  const partialPending = pending && (pending.s1 === null) !== (pending.s2 === null);
  if (hasResult && saved) {
    const pts = calcTotalPoints(pred, result, m);
    footHtml = `<div class="dig-card-foot"><span class="dig-saved-pill"><span class="check">✓</span>YOUR PICK · ${pred.s1}–${pred.s2}</span><button class="dig-points-pill" onclick="showBreakdown('${m.id}','${currentUser.uid}')">+${pts} PTS ›</button></div>`;
  } else if (isSaving) {
    footHtml = `<div class="dig-card-foot"><span class="hint"><span class="dot"></span>SAVING…</span></div>`;
  } else if (partialPending && canEdit) {
    footHtml = `<div class="dig-card-foot"><span class="hint"><span class="dot"></span>PICK BOTH SCORES TO SAVE</span>${hasOverride?'<span class="dig-override-chip" title="Saving will use up this override">🔓 OVERRIDE — 1 EDIT</span>':''}</div>`;
  } else if (saved && canEdit) {
    footHtml = `<div class="dig-card-foot"><span class="dig-saved-pill"><span class="check">✓</span>SAVED · ${pred.s1}–${pred.s2}</span>${hasOverride?'<span class="dig-override-chip" title="Saving will use up this override">🔓 OVERRIDE — 1 EDIT</span>':''}<button class="dig-clear-btn" onclick="digClearPick('${m.id}')">CLEAR</button></div>`;
  } else if (canEdit) {
    footHtml = `<div class="dig-card-foot"><span class="hint"><span class="dot"></span>PICK SCORES — SAVES AUTOMATICALLY</span>${hasOverride?'<span class="dig-override-chip" title="Saving will use up this override">🔓 OVERRIDE — 1 EDIT</span>':''}</div>`;
  } else if (!canEdit && !saved) {
    footHtml = '<div class="dig-card-foot"><span class="hint">NO PICK ENTERED BEFORE LOCK</span></div>';
  } else if (!canEdit && saved) {
    footHtml = `<div class="dig-card-foot"><span class="dig-saved-pill"><span class="check">✓</span>LOCKED · ${pred.s1}–${pred.s2}</span></div>`;
  }

  const cardCls = 'dig-list-card' + (saved?' is-saved':'') + (locked&&!canEdit?' is-locked':'') + (hasResult?' has-result':'');
  return `<div class="${cardCls}" data-match-id="${m.id}" data-group="${m.group}">
    <div class="dig-list-card-meta">
      <span class="dig-chip-date">${formatDate(m.date)}</span>
      ${statusHtml}
    </div>
    <div class="dig-teams-row dig-teams-tappable" onclick="openMatchBrief('${m.id}')">
      <div class="dig-team-lane"><span class="dig-team-flag">${f1}</span><div class="dig-team-meta"><div class="dig-team-name">${t1Name}</div></div></div>
      <span class="dig-vs">VS</span>
      <div class="dig-team-lane right"><span class="dig-team-flag">${f2}</span><div class="dig-team-meta"><div class="dig-team-name">${t2Name}</div></div></div>
    </div>
    ${scoreCol}
    ${r32Col}
    ${footHtml}
  </div>`;
}

// ── MISSING-PICKS NUDGE ──
function getMissingSoon() {
  const soon = 24 * 3600 * 1000;
  return MATCHES.filter(m => {
    const ms = msUntilLock(m);
    return ms > 0 && ms <= soon && allPredictions[m.id]?.s1 === undefined && !pendingEdits[m.id];
  }).sort((a,b)=>new Date(a.date)-new Date(b.date));
}

function updatePickNudge() {
  const missing = getMissingSoon();
  const banner = document.getElementById("missing-picks-banner");
  const badge = document.getElementById("predict-badge");
  if (banner) {
    if (missing.length) {
      banner.style.display = "flex";
      banner.innerHTML = `<span>⚠️ <strong>${missing.length} match${missing.length>1?'es':''}</strong> lock${missing.length>1?'':'s'} in the next 24h and you haven't picked yet.</span>
        <button class="btn btn-primary btn-xs" onclick="jumpToFirstMissing()">Go to first</button>`;
    } else {
      banner.style.display = "none";
    }
  }
  if (badge) {
    badge.textContent = missing.length;
    badge.style.display = missing.length ? "inline-flex" : "none";
  }
}

window.jumpToFirstMissing = function() {
  const missing = getMissingSoon();
  if (!missing.length) return;
  const card = document.querySelector(`.dig-list-card[data-match-id="${missing[0].id}"]`);
  if (card) {
    card.scrollIntoView({ behavior:"smooth", block:"center" });
    card.classList.add("dig-flash");
    setTimeout(()=>card.classList.remove("dig-flash"), 1600);
  }
};

function renderMatches() {
  const container = document.getElementById("matches-list");
  if (!container || !currentUser) return;

  const phaseMatches = MATCHES.filter(m =>
    activePhase === "groups" ? GROUP_STAGE_GROUPS.has(m.group) : m.group === activePhase
  );
  const sorted = [...phaseMatches].sort((a,b) => new Date(a.date) - new Date(b.date));
  const past = sorted.filter(isFinishedTime);
  const upcoming = sorted.filter(m => !isFinishedTime(m));
  let html = '';

  if (past.length) {
    html += `<button class="dig-show-past" onclick="togglePast()">${showPast?'▲ Hide':'▼ Show'} ${past.length} earlier match${past.length>1?'es':''}</button>`;
    if (showPast) {
      let lastDay = null;
      past.forEach(m => {
        const day = localDayKey(m.date);
        if (day !== lastDay) { html += `<div class="dig-date-header">${formatDateHeading(m.date)}</div>`; lastDay = day; }
        html += buildMatchCard(m);
      });
      if (upcoming.length) html += `<div class="dig-upcoming-rule">UPCOMING</div>`;
    }
  }

  if (upcoming.length) {
    let lastDay = null;
    upcoming.forEach(m => {
      const day = localDayKey(m.date);
      if (day !== lastDay) { html += `<div class="dig-date-header">${formatDateHeading(m.date)}</div>`; lastDay = day; }
      html += buildMatchCard(m);
    });
  } else if (!past.length) {
    html = '<div class="empty-state"><div class="empty-icon">📭</div><div class="empty-title">No matches</div></div>';
  } else if (!showPast) {
    html += '<div class="empty-state"><div class="empty-icon">🏁</div><div class="empty-title">Group Stage Complete</div><div class="text-muted text-sm">Show earlier matches above to review results.</div></div>';
  }
  container.innerHTML = html;
  updatePickNudge();
}

function digSelectHtml(matchId, side, value) {
  const hasVal = Number.isInteger(value);
  let opts = `<option value=""${hasVal?'':' selected'} disabled hidden>–</option>`;
  opts += Array.from({length:21},(_,n)=>`<option value="${n}"${hasVal&&n===value?' selected':''}>${n}</option>`).join('');
  return `<select class="dig-score-select${hasVal?'':' is-empty'}" data-match="${matchId}" data-side="${side}" onchange="digScoreChanged(this)" aria-label="${side==='s1'?'Home':'Away'} score">${opts}</select>`;
}

// Round of 32 penalty-shootout score pick — same look as digSelectHtml, but
// disabled (greyed out) whenever the player's saved regulation score isn't
// a draw, and routed through its own change handler/save path.
function digPenSelectHtml(matchId, side, value, disabled) {
  const hasVal = Number.isInteger(value);
  let opts = `<option value=""${hasVal?'':' selected'} disabled hidden>–</option>`;
  opts += Array.from({length:6},(_,n)=>`<option value="${n}"${hasVal&&n===value?' selected':''}>${n}</option>`).join('');
  return `<select class="dig-score-select dig-pen-select${hasVal?'':' is-empty'}" data-match="${matchId}" data-side="${side}" ${disabled?'disabled':''} onchange="digPenChanged(this)" aria-label="${side==='pen1'?'Home':'Away'} penalty score">${opts}</select>`;
}

// Renders the "ADVANCES" team-tab pair. The implied/chosen team is always
// highlighted; `interactive` controls whether it's clickable (only true in
// the genuinely ambiguous case — see resolveAdvancingPick). `correctness`
// (only set once a result is in) tints the highlighted team without
// changing which one is lit.
function renderAdvTabs(matchId, t1Name, t2Name, selected, interactive, isSaving, correctness) {
  const btn = (team) => {
    const isSel = selected === team;
    let cls = 'dig-adv-btn';
    if (isSel) cls += ' is-selected';
    if (isSel && correctness) cls += correctness === 'correct' ? ' is-correct' : ' is-wrong';
    const clickable = interactive && !isSaving;
    const attrs = clickable
      ? ` onclick="digAdvChanged('${matchId}', ${escapeHtml(JSON.stringify(team))})"`
      : ' disabled';
    return `<button type="button" class="${cls}"${attrs}>${escapeHtml(team)}</button>`;
  };
  return `<div class="dig-adv-row">
    <span class="dig-adv-label">ADVANCES</span>
    <div class="dig-adv-btns">${btn(t1Name)}${btn(t2Name)}</div>
  </div>`;
}

function validateScore(v) {
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 && n <= 20;
}

function validatePenScore(v) {
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 && n <= 5;
}

// Shared lock check for any pick write (score, advancing-team, or penalty
// score): a player can save while the match is open, or once via a granted
// override; admins can always save. Returns null if blocked, otherwise
// whether an override was consumed (caller must delete it after saving).
function checkCanSavePick(match) {
  const locked = isLocked(match);
  const overrideKey = currentUser.uid + "_" + match.id;
  const hadOverride = !!overrides[overrideKey]?.open;
  if (locked && !hadOverride && !(isAdmin && beforeKickoff(match))) return null;
  return { hadOverride, overrideKey };
}

// Auto-save: fires on every dropdown change, debounced; saves once both
// scores are chosen. Pending values are kept in state so live re-renders
// from Firestore snapshots can't wipe an in-progress selection.
window.digScoreChanged = function(sel) {
  const card = sel.closest('.dig-list-card');
  if (!card) return;
  const matchId = card.dataset.matchId;
  const group = card.dataset.group;
  sel.classList.remove('is-empty');

  const v1raw = card.querySelector('.dig-score-select[data-side="s1"]').value;
  const v2raw = card.querySelector('.dig-score-select[data-side="s2"]').value;
  const s1 = v1raw === '' ? null : parseInt(v1raw, 10);
  const s2 = v2raw === '' ? null : parseInt(v2raw, 10);
  pendingEdits[matchId] = { ...pendingEdits[matchId], s1, s2 };

  // R32: the penalty-shootout pick only applies to a draw. The moment the
  // chosen regulation score is no longer a draw, reset any in-progress
  // penalty values and cancel their pending save so the boxes deactivate
  // (and clear) immediately. digSavePick clears the saved copy server-side.
  const isDrawPick = s1 !== null && s2 !== null && s1 === s2;
  if (isKoScored(group) && !isDrawPick) {
    if (pendingEdits[matchId]) { pendingEdits[matchId].pen1 = null; pendingEdits[matchId].pen2 = null; }
    clearTimeout(autoSaveTimers[matchId + '_pen']);
  }

  clearTimeout(autoSaveTimers[matchId]);
  if (s1 !== null && s2 !== null) {
    autoSaveTimers[matchId] = setTimeout(() => digSavePick(matchId, group, s1, s2), 500);
    if (isKoScored(group)) renderMatches(); // toggle the penalty boxes live
  } else {
    renderMatches(); // update foot hint to "pick both scores"
  }
};

async function digSavePick(matchId, group, s1, s2) {
  const match = MATCHES.find(m=>m.id===matchId);
  if (!match) return;
  if (!validateScore(s1) || !validateScore(s2)) { toast("Scores must be integers from 0 to 20","error"); return; }
  const access = checkCanSavePick(match);
  if (!access) {
    delete pendingEdits[matchId];
    toast("This match has locked — pick not saved","error");
    renderMatches();
    return;
  }
  savingMatches.add(matchId);
  renderMatches();
  try {
    const data = { s1, s2, group, savedAt: serverTimestamp() };
    // R32: a penalty-shootout pick only applies to a drawn score — clear any
    // stale one left over from a previous draw pick once the score changes
    // to a decisive result, instead of leaving it sitting there disabled.
    // Also drop it from the local pending-edit cache right here, since that
    // cache otherwise never learns the field was deleted server-side and
    // would keep showing the stale value until a full page reload.
    if (isKoScored(group) && s1 !== s2) {
      data.pen1 = deleteField();
      data.pen2 = deleteField();
      clearTimeout(autoSaveTimers[matchId + '_pen']);
      if (pendingEdits[matchId]) {
        delete pendingEdits[matchId].pen1;
        delete pendingEdits[matchId].pen2;
      }
    }
    await setDoc(doc(db, "predictions_" + currentUser.uid, matchId), data, { merge: true });
    if (access.hadOverride) {
      await deleteDoc(doc(db,"overrides",access.overrideKey));
      toast("Pick saved — your one-time override has been used","success",4500);
    } else {
      toast("Pick saved","success",1800);
    }
    delete pendingEdits[matchId];
  } catch(e) {
    if (e.code === "permission-denied") {
      delete pendingEdits[matchId];
      toast("This match has locked — pick not saved", "error");
    } else {
      toast("Save failed: " + e.message, "error");
    }
  } finally {
    savingMatches.delete(matchId);
    renderMatches();
  }
}

// Round of 32 "who advances" pick — standalone from the score pick, since a
// knockout game can flip on penalties regardless of what score someone
// predicted. Only offered once a score has been saved (Firestore rules
// require s1/s2 to already be present on the doc).
window.digAdvChanged = async function(matchId, teamName) {
  const match = MATCHES.find(m=>m.id===matchId);
  if (!match) return;
  const access = checkCanSavePick(match);
  if (!access) { toast("This match has locked — pick not saved","error"); return; }
  savingMatches.add(matchId);
  renderMatches();
  try {
    await setDoc(doc(db, "predictions_" + currentUser.uid, matchId), {
      adv: teamName, group: match.group, savedAt: serverTimestamp()
    }, { merge: true });
    if (access.hadOverride) {
      await deleteDoc(doc(db,"overrides",access.overrideKey));
      toast("Advancing pick saved — your one-time override has been used","success",4500);
    } else {
      toast("Advancing pick saved","success",1800);
    }
  } catch(e) {
    toast(e.code === "permission-denied" ? "This match has locked — pick not saved" : "Save failed: " + e.message, "error");
  } finally {
    savingMatches.delete(matchId);
    renderMatches();
  }
};

// Round of 32 penalty-shootout score pick — debounced auto-save, same
// pattern as digScoreChanged/digSavePick. Disabled in the UI (and re-checked
// here) unless the player's saved regulation score is currently a draw.
window.digPenChanged = function(sel) {
  const card = sel.closest('.dig-list-card');
  if (!card) return;
  const matchId = card.dataset.matchId;
  sel.classList.remove('is-empty');

  const v1raw = card.querySelector('.dig-pen-select[data-side="pen1"]').value;
  const v2raw = card.querySelector('.dig-pen-select[data-side="pen2"]').value;
  const pen1 = v1raw === '' ? null : parseInt(v1raw, 10);
  const pen2 = v2raw === '' ? null : parseInt(v2raw, 10);
  pendingEdits[matchId] = { ...pendingEdits[matchId], pen1, pen2 };

  clearTimeout(autoSaveTimers[matchId + '_pen']);
  if (pen1 !== null && pen2 !== null) {
    autoSaveTimers[matchId + '_pen'] = setTimeout(() => digSavePenPick(matchId, pen1, pen2), 500);
  } else {
    renderMatches();
  }
};

async function digSavePenPick(matchId, pen1, pen2) {
  const match = MATCHES.find(m=>m.id===matchId);
  if (!match) return;
  // Use the effective regulation score — a pending (just-chosen) draw counts,
  // not only an already-saved one, since the penalty boxes activate the
  // moment a draw is picked.
  const pred = allPredictions[matchId];
  const pend = pendingEdits[matchId];
  const effS1 = pend?.s1 !== undefined ? pend.s1 : pred?.s1;
  const effS2 = pend?.s2 !== undefined ? pend.s2 : pred?.s2;
  if (effS1 == null || effS2 == null || effS1 !== effS2) {
    toast("Penalty pick only applies once you've predicted a draw","error");
    renderMatches();
    return;
  }
  if (!validatePenScore(pen1) || !validatePenScore(pen2)) { toast("Penalty scores must be integers from 0 to 5","error"); return; }
  // A tied predicted penalty score is allowed — it means "I'm not sure who
  // wins the shootout," and the advancing pick falls back to a manual
  // choice in that case (see resolveAdvancingPick).
  const access = checkCanSavePick(match);
  if (!access) {
    toast("This match has locked — pick not saved","error");
    renderMatches();
    return;
  }
  savingMatches.add(matchId);
  renderMatches();
  try {
    // Write s1/s2 alongside the penalty score: if the regulation save hasn't
    // landed yet, this still satisfies the Firestore rule that requires both
    // scores on the (merged) prediction doc. Values are identical (a draw).
    await setDoc(doc(db, "predictions_" + currentUser.uid, matchId), {
      s1: effS1, s2: effS2, pen1, pen2, group: match.group, savedAt: serverTimestamp()
    }, { merge: true });
    if (access.hadOverride) {
      await deleteDoc(doc(db,"overrides",access.overrideKey));
      toast("Penalty pick saved — your one-time override has been used","success",4500);
    } else {
      toast("Penalty pick saved","success",1800);
    }
  } catch(e) {
    toast(e.code === "permission-denied" ? "This match has locked — pick not saved" : "Save failed: " + e.message, "error");
  } finally {
    savingMatches.delete(matchId);
    renderMatches();
  }
}

window.digClearPick = async function(matchId) {
  if (!(await showConfirm("Clear your pick for this match?", "Clear pick"))) return;
  try { await deleteDoc(doc(db,"predictions_"+currentUser.uid,matchId)); delete pendingEdits[matchId]; toast("Pick cleared","info"); }
  catch(e) { toast("Error: "+e.message,"error"); }
};

// ── POINTS BREAKDOWN ──
window.showBreakdown = function(matchId, uid) {
  const match = MATCHES.find(m=>m.id===matchId);
  const result = allResults[matchId];
  if (!match || !result) return;
  let pred = null;
  if (uid === currentUser.uid) pred = allPredictions[matchId];
  else if (predsCache?.preds?.[uid]) pred = predsCache.preds[uid][matchId];
  if (!pred) return;

  const { t1, t2 } = resolveMatchTeamNames(match, result);
  const rows = calcPointsBreakdown(pred, result, match.group, t1, t2);
  const who = uid === currentUser.uid ? "Your pick" :
    escapeHtml(predsCache?.players?.find(p=>p.uid===uid)?.name || "Pick");

  let extraRowsHtml = '';
  let total = rows.reduce((s,r)=>s+(r.hit?r.pts:0),0);
  if (isKoScored(match.group)) {
    const penRows = calcPenaltyBreakdown(pred, result, t1, t2);
    const penTotal = penRows.reduce((s,r)=>s+(r.hit?r.pts:0),0);
    const winnerPts = calcWinnerBonus(pred, result, t1, t2, match.group);
    total += penTotal + winnerPts;
    extraRowsHtml = `
      ${penRows.map(r=>`
        <div class="bd-row${r.hit?' hit':''}">
          <span class="bd-mark">${r.hit?'✓':'✗'}</span>
          <span class="bd-label">${r.label}</span>
          <span class="bd-pts">${r.hit?'+'+r.pts:'0'}</span>
        </div>`).join('')}
      <div class="bd-row${winnerPts>0?' hit':''}">
        <span class="bd-mark">${winnerPts>0?'✓':'✗'}</span>
        <span class="bd-label">Correct winner pick (+${winnerBonusFor(match.group)})</span>
        <span class="bd-pts">${winnerPts>0?'+'+winnerPts:'0'}</span>
      </div>`;
  }
  const effectiveAdvForDisplay = isKoScored(match.group) ? resolveAdvancingPick(pred, t1, t2).team : null;
  const advLine = effectiveAdvForDisplay ? ` · picked <strong>${escapeHtml(effectiveAdvForDisplay)}</strong> to advance` : '';

  document.getElementById("breakdown-body").innerHTML = `
    <div class="bd-match">${teamFlag(t1)} <span class="bd-score">${result.s1}–${result.s2}</span> ${teamFlag(t2,true)}</div>
    <div class="bd-pick">${who}: <strong>${pred.s1}–${pred.s2}</strong>${advLine} · ${KO_GROUPS.includes(match.group)?match.group:'Group '+match.group} scoring</div>
    ${rows.map(r=>`
      <div class="bd-row${r.hit?' hit':''}">
        <span class="bd-mark">${r.hit?'✓':'✗'}</span>
        <span class="bd-label">${r.label}</span>
        <span class="bd-pts">${r.hit?'+'+r.pts:'0'}</span>
      </div>`).join('')}
    ${extraRowsHtml}
    <div class="bd-total"><span>Total</span><span>+${total} pts</span></div>`;
  document.getElementById("breakdown-overlay").classList.add("open");
};

window.closeBreakdown = function() {
  document.getElementById("breakdown-overlay").classList.remove("open");
};

// ── MATCH BRIEF ──
const CAPITALS = {
  'Argentina':[-34.61,-58.38],'Australia':[-35.28,149.13],'Belgium':[50.85,4.35],
  'Brazil':[-15.78,-47.93],'Cameroon':[3.87,11.52],'Canada':[45.42,-75.69],
  'Chile':[-33.46,-70.65],'Colombia':[4.71,-74.07],'Costa Rica':[9.93,-84.08],
  'Croatia':[45.81,15.98],'Denmark':[55.68,12.57],'Ecuador':[-0.23,-78.52],
  'England':[51.51,-0.13],'France':[48.85,2.35],'Germany':[52.52,13.41],
  'Ghana':[5.55,-0.22],'Iran':[35.69,51.42],'Italy':[41.90,12.49],
  'Japan':[35.69,139.69],'Mexico':[19.43,-99.13],'Morocco':[33.99,-6.85],
  'Netherlands':[52.37,4.90],'Nigeria':[9.07,7.40],'Panama':[8.99,-79.52],
  'Peru':[-12.05,-77.04],'Poland':[52.23,21.01],'Portugal':[38.72,-9.14],
  'Qatar':[25.29,51.53],'Saudi Arabia':[24.69,46.72],'Senegal':[14.69,-17.44],
  'Serbia':[44.80,20.46],'South Korea':[37.57,126.98],'Spain':[40.42,-3.70],
  'Switzerland':[46.95,7.44],'Tunisia':[36.82,10.18],
  'Uruguay':[-34.90,-56.19],'Wales':[51.48,-3.18],'Scotland':[55.95,-3.19],
  'Czech Republic':[50.08,14.44],'Slovakia':[48.15,17.11],'Hungary':[47.50,19.04],
  'Romania':[44.44,26.10],'Austria':[48.21,16.37],'Turkey':[39.93,32.86],
  'Ukraine':[50.45,30.52],'Greece':[37.98,23.73],'Albania':[41.33,19.82],
  'Georgia':[41.69,44.83],'Slovenia':[46.05,14.51],'Algeria':[36.74,3.06],
  'Egypt':[30.06,31.25],'Mali':[12.65,-8.00],'Ivory Coast':[5.35,-4.00],
  'South Africa':[-25.75,28.19],'DR Congo':[-4.32,15.32],'Zambia':[-15.42,28.28],
  'Tanzania':[-6.17,35.74],'Ethiopia':[9.03,38.74],'Angola':[-8.84,13.24],
  'Mozambique':[-25.97,32.59],'Botswana':[-24.65,25.91],'Zimbabwe':[-17.83,31.05],
  'Namibia':[-22.56,17.08],'Uganda':[0.32,32.58],'Kenya':[-1.29,36.82],
  'Jamaica':[17.99,-76.79],'Trinidad and Tobago':[10.65,-61.52],
  'Honduras':[14.09,-87.21],'El Salvador':[13.70,-89.22],'Guatemala':[14.64,-90.51],
  'Haiti':[18.54,-72.34],'Cuba':[23.13,-82.38],'Venezuela':[10.49,-66.88],
  'Bolivia':[-16.50,-68.15],'Paraguay':[-25.29,-57.65],'Bahrain':[26.23,50.59],
  'Kuwait':[29.37,47.98],'Oman':[23.61,58.59],'Jordan':[31.95,35.93],
  'Lebanon':[33.89,35.50],'Iraq':[33.34,44.40],'Syria':[33.51,36.29],
  'China':[39.91,116.39],'India':[28.61,77.20],'Indonesia':[-6.21,106.85],
  'Thailand':[13.75,100.52],'Vietnam':[21.03,105.85],'Malaysia':[3.15,101.70],
  'Philippines':[14.60,120.98],'New Zealand':[-41.29,174.78],
  'United Arab Emirates':[24.47,54.37],'Uzbekistan':[41.31,69.24],
  'Kyrgyzstan':[42.87,74.60],'Tajikistan':[38.56,68.77],
  'Palestine':[31.90,35.20],'Libya':[32.89,13.18],'Sudan':[15.55,32.53],
  'Somalia':[2.05,45.34],'Rwanda':[-1.94,30.06],'Burkina Faso':[12.37,-1.52],
  'Chad':[12.11,15.04],'Niger':[13.51,2.11],'Mauritania':[18.09,-15.97],
  'Gabon':[0.39,9.45],'Republic of Congo':[-4.27,15.28],'Benin':[6.37,2.42],
  'Togo':[6.14,1.22],'Ghana':[5.55,-0.22],'Sierra Leone':[8.49,-13.23],
  'Guinea':[9.52,-13.67],'Gambia':[13.45,-16.58],'Cape Verde':[14.93,-23.51],
  'New Caledonia':[-22.28,166.47],'Tahiti':[-17.53,-149.56],
  'Curacao':[12.11,-68.93],
  'Guyana':[6.80,-58.16],'Suriname':[5.87,-55.17],'Belize':[17.25,-88.77],
  'Nicaragua':[12.13,-86.29],'USA':[38.90,-77.04],
  'Korea Republic':[37.57,126.98],'Korea DPR':[39.02,125.75],
  'Türkiye':[39.93,32.86],'Czechia':[50.08,14.44],
  'Bosnia-Herzegovina':[43.85,18.41],'Bosnia and Herzegovina':[43.85,18.41],
  'North Macedonia':[42.00,21.43],
  'Kosovo':[42.67,21.17],'Montenegro':[42.44,19.26],'Armenia':[40.18,44.51],
  'Azerbaijan':[40.41,49.87],'Belarus':[53.90,27.57],'Moldova':[47.01,28.86],
  'Lithuania':[54.69,25.28],'Latvia':[56.95,24.11],'Estonia':[59.44,24.75],
  'Finland':[60.17,24.94],'Norway':[59.91,10.75],'Sweden':[59.33,18.07],
  'Iceland':[64.14,-21.90],'Ireland':[53.33,-6.25],'Northern Ireland':[54.60,-5.93],
  'Luxembourg':[49.61,6.13],'Malta':[35.90,14.51],'Cyprus':[35.17,33.37],
  'Faroe Islands':[61.89,-6.91],'Andorra':[42.51,1.52],'Gibraltar':[36.14,-5.35],
  'Liechtenstein':[47.14,9.52],'San Marino':[43.94,12.46],
  'Bermuda':[32.29,-64.78],
  'Dominican Republic':[18.48,-69.91],'Puerto Rico':[18.47,-66.10],
  'Martinique':[14.64,-61.02],'Guadeloupe':[16.00,-61.73],
  'St Kitts and Nevis':[17.30,-62.73],'Antigua and Barbuda':[17.12,-61.85],
  'Barbados':[13.09,-59.62],'St Vincent and the Grenadines':[13.16,-61.23],
  'Grenada':[12.05,-61.74],'St Lucia':[13.90,-60.98],'Dominica':[15.30,-61.39],
  'Montserrat':[16.75,-62.20],'Turks and Caicos':[21.47,-71.14],
  'Anguilla':[18.22,-63.05],'Aruba':[12.52,-70.03],'Bonaire':[12.13,-68.27],
  'British Virgin Islands':[18.42,-64.64],'US Virgin Islands':[18.34,-65.07],
  'Bahamas':[25.04,-77.39],'Cayman Islands':[19.29,-81.37],
  'IR Iran':[35.69,51.42],'Cote d\'Ivoire':[5.35,-4.00],'Cabo Verde':[14.93,-23.51]
};

const FIFA_RANKS = {
  'Argentina':1,'France':2,'England':3,'Belgium':4,'Brazil':5,
  'Portugal':6,'Netherlands':7,'Spain':8,'Italy':9,'Croatia':10,
  'USA':11,'Mexico':12,'Germany':13,'Uruguay':14,'Colombia':15,
  'Denmark':16,'Switzerland':17,'Senegal':18,'Morocco':19,'Japan':20,
  'South Korea':21,'Ecuador':22,'Poland':23,'Australia':24,'Austria':25,
  'Ukraine':26,'Hungary':27,'Turkey':28,'Serbia':29,'Canada':30,
  'Costa Rica':31,'Chile':32,'Peru':33,'Panama':34,'Norway':35,
  'Czech Republic':36,'Scotland':37,'Paraguay':38,'Venezuela':39,'Bolivia':40,
  'Algeria':41,'Egypt':42,'Nigeria':43,'Ivory Coast':44,
  'Cameroon':45,'Ghana':46,'Mali':47,'Tunisia':48,
  'South Africa':49,'Saudi Arabia':50,'Iran':51,'Korea Republic':21,
  'Qatar':52,'UAE':53,'Iraq':54,'Uzbekistan':55,'China':56,
  'Vietnam':57,'Thailand':58,'New Zealand':59,'Honduras':60,
  'Jamaica':61,'El Salvador':62,'Guatemala':63,'Haiti':64,
  'Trinidad and Tobago':65,'Cuba':66,'Curacao':67,'Nicaragua':68,
  'Guyana':69,'Bermuda':70,'Suriname':71,'Cayman Islands':72,
  'Türkiye':28,'Czechia':36,'Bosnia-Herzegovina':73,
  'Bosnia and Herzegovina':73,
  'Wales':74,'Romania':75,'Slovakia':76,'Greece':77,'Albania':78,
  'North Macedonia':79,'Kosovo':80,'Finland':81,'Sweden':82,
  'Ireland':83,'Iceland':84,'Russia':85,
  'DR Congo':86,'Angola':87,'Zambia':88,'Tanzania':89,
  'Uganda':90,'Kenya':91,'Mozambique':92,'Zimbabwe':93,
  'Botswana':94,'Namibia':95,'Rwanda':96,'Ethiopia':97,
  'Burkina Faso':98,'Guinea':99,
  'Benin':100,'Togo':101,'Sierra Leone':102,'Gambia':103,
  'Cape Verde':104,'Cabo Verde':104,'Georgia':105,'Armenia':106,
  'Azerbaijan':107,'Belarus':108,'Moldova':109,'Lithuania':110,
  'Latvia':111,'Estonia':112,'Luxembourg':113,
  'Cyprus':114,'Malta':115,'Andorra':116,'Gibraltar':117,
  'San Marino':118,'Liechtenstein':119,'Faroe Islands':120,
  'Tahiti':121,'New Caledonia':122,'Indonesia':123,'Philippines':124,
  'Malaysia':125,'India':126,'Taiwan':127,'Jordan':128,
  'Lebanon':129,'Oman':130,'Kuwait':131,'Bahrain':132,
  'Syria':133,'Kyrgyzstan':134,'Tajikistan':135,'Palestine':136,
  'IR Iran':51,'Cote d\'Ivoire':44
};

function slerp(lat1, lng1, lat2, lng2, t) {
  const toRad = d => d * Math.PI / 180;
  const r1 = toRad(lat1), ln1 = toRad(lng1);
  const r2 = toRad(lat2), ln2 = toRad(lng2);
  const x1 = Math.cos(r1)*Math.cos(ln1), y1 = Math.cos(r1)*Math.sin(ln1), z1 = Math.sin(r1);
  const x2 = Math.cos(r2)*Math.cos(ln2), y2 = Math.cos(r2)*Math.sin(ln2), z2 = Math.sin(r2);
  const dot = Math.min(1, x1*x2 + y1*y2 + z1*z2);
  const omega = Math.acos(dot);
  if (omega < 1e-6) return [lat1 + (lat2-lat1)*t, lng1 + (lng2-lng1)*t];
  const s = 1/Math.sin(omega);
  const a = Math.sin((1-t)*omega)*s, b = Math.sin(t*omega)*s;
  const xm = a*x1+b*x2, ym = a*y1+b*y2, zm = a*z1+b*z2;
  const latOut = Math.atan2(zm, Math.sqrt(xm*xm+ym*ym)) * 180/Math.PI;
  const lngOut = Math.atan2(ym, xm) * 180/Math.PI;
  return [latOut, lngOut];
}

function calcWinProbs(rank1, rank2) {
  const DRAW_BASE = 0.22;
  const K = 0.025;
  const diff = (rank2 - rank1);
  const rawHome = 1/(1+Math.pow(10,-diff*K));
  const drawAdj = DRAW_BASE * (1 - 0.4*Math.min(1, Math.abs(diff)/40));
  const home = rawHome * (1 - drawAdj);
  const away = (1 - rawHome) * (1 - drawAdj);
  return { home, draw: drawAdj, away };
}

async function renderGlobe(cap1, cap2) {
  const SIZE = 200, R = 90, cx = SIZE/2, cy = SIZE/2;
  const midLat = (cap1[0]+cap2[0])/2;
  const midLng = (cap1[1]+cap2[1])/2;

  const proj = geoOrthographic()
    .scale(R)
    .translate([cx, cy])
    .rotate([-midLng, -midLat, 0])
    .clipAngle(90);
  const path = geoPath(proj);
  const graticule = geoGraticule().step([20,20])();

  const world = await loadWorldData();
  const countries = feature(world, world.objects.countries);

  const countrySvg = countries.features.map(f => {
    const d = path(f);
    return d ? `<path d="${d}" fill="var(--surface3)" stroke="var(--border2)" stroke-width="0.5"/>` : '';
  }).join('');

  const gratD = path(graticule);
  const gratSvg = gratD ? `<path d="${gratD}" fill="none" stroke="var(--border)" stroke-width="0.4" opacity="0.6"/>` : '';

  const arcLine = { type:'LineString', coordinates: [] };
  for (let i = 0; i <= 60; i++) {
    const [lat, lng] = slerp(cap1[0],cap1[1],cap2[0],cap2[1],i/60);
    arcLine.coordinates.push([lng, lat]);
  }
  const arcD = path(arcLine);
  const arcSvg = arcD ? `<path d="${arcD}" fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-dasharray="5,4" opacity="0.8"/>` : '';

  const pin = (latLng, delay) => {
    const [x,y] = proj([latLng[1], latLng[0]]);
    if (x==null) return '';
    const toRad = d => d*Math.PI/180;
    const clat=toRad(latLng[0]), clng=toRad(latLng[1]-midLng), mlat=toRad(midLat);
    const cosC = Math.sin(mlat)*Math.sin(clat) + Math.cos(mlat)*Math.cos(clat)*Math.cos(clng);
    if (cosC <= 0) return '';
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="var(--accent)" opacity="0.95">
      <animate attributeName="r" values="4;7;4" dur="2s" begin="${delay}s" repeatCount="indefinite"/>
      <animate attributeName="opacity" values="1;0.35;1" dur="2s" begin="${delay}s" repeatCount="indefinite"/>
    </circle>`;
  };

  return `<svg viewBox="0 0 ${SIZE} ${SIZE}" xmlns="http://www.w3.org/2000/svg">
    <circle cx="${cx}" cy="${cy}" r="${R}" fill="var(--surface2)" stroke="var(--border2)" stroke-width="1"/>
    ${countrySvg}${gratSvg}${arcSvg}
    ${pin(cap1,0)}${pin(cap2,0.6)}
  </svg>`;
}

window.openMatchBrief = async function(matchId) {
  const match = MATCHES.find(m => m.id === matchId);
  if (!match) return;

  const { t1, t2 } = resolveMatchTeamNames(match);
  const f1 = FLAGS[t1] || '';
  const f2 = FLAGS[t2] || '';
  const r1 = FIFA_RANKS[t1] || '—';
  const r2 = FIFA_RANKS[t2] || '—';
  const cap1 = CAPITALS[t1];
  const cap2 = CAPITALS[t2];

  document.getElementById('brief-teams-header').innerHTML = `
    <div class="brief-team-col">
      <div class="brief-flag">${f1}</div>
      <div class="brief-team-name">${t1}</div>
      <div class="brief-rank">${typeof r1==='number'?'#'+r1:'—'}</div>
    </div>
    <div class="brief-vs-col"><div class="brief-vs">VS</div></div>
    <div class="brief-team-col right">
      <div class="brief-flag">${f2}</div>
      <div class="brief-team-name">${t2}</div>
      <div class="brief-rank">${typeof r2==='number'?'#'+r2:'—'}</div>
    </div>`;

  const rk1 = typeof r1 === 'number' ? r1 : 50;
  const rk2 = typeof r2 === 'number' ? r2 : 50;
  const { home, draw, away } = calcWinProbs(rk1, rk2);
  const hp = Math.round(home*100), dp = Math.round(draw*100), ap = Math.round(away*100);
  document.getElementById('brief-prob-bar').innerHTML = `
    <div class="brief-prob-seg home" style="width:${hp}%">${hp}%</div>
    <div class="brief-prob-seg draw" style="width:${dp}%">${dp}%</div>
    <div class="brief-prob-seg away" style="width:${ap}%">${ap}%</div>`;
  document.getElementById('brief-leg-home').textContent = `${t1} WIN`;
  document.getElementById('brief-leg-draw').textContent = 'DRAW';
  document.getElementById('brief-leg-away').textContent = `${t2} WIN`;

  document.getElementById('match-brief-overlay').classList.add('open');
  document.body.style.overflow = 'hidden';

  const globeEl = document.getElementById('brief-globe-wrap');
  if (cap1 && cap2) {
    globeEl.style.display = '';
    globeEl.innerHTML = '<div class="loading" style="height:200px"><div class="spinner"></div></div>';
    try {
      globeEl.innerHTML = await renderGlobe(cap1, cap2);
    } catch(e) {
      globeEl.innerHTML = '';
    }
  } else {
    globeEl.style.display = 'none';
  }
};

window.closeBrief = function() {
  document.getElementById('match-brief-overlay').classList.remove('open');
  document.body.style.overflow = '';
};

// ── SHARED PREDICTIONS CACHE (Standings + Picks + Bracket) ──
// Fetches every player's predictions and bracket picks once and reuses
// them. Points are always recomputed locally from the live `allResults`
// snapshot, so totals stay fresh without re-reading N×88 documents on
// every tab visit.
let predsFetchPromise = null;
async function fetchAllPlayerPreds(force = false) {
  if (!force && predsCache && Date.now() - predsCache.fetchedAt < PREDS_CACHE_TTL) return predsCache;
  if (!force && predsFetchPromise) return predsFetchPromise;
  predsFetchPromise = (async () => {
    const playersSnap = await getDocs(collection(db,"players"));
    const players = [];
    playersSnap.forEach(d=>{ const p = {uid:d.id,...d.data()}; if (!p.hidden) players.push(p); });
    const [predResults, bracketPicks] = await Promise.all([
      Promise.all(players.map(p=>getDocs(collection(db,`predictions_${p.uid}`)))),
      fetchAllBracketPicks(),
    ]);
    const preds = {};
    players.forEach((p,i)=>{
      preds[p.uid]={};
      predResults[i].forEach(d=>{ preds[p.uid][d.id]=d.data(); });
    });
    predsCache = { players, preds, bracketPicks, fetchedAt: Date.now() };
    predsFetchPromise = null;
    return predsCache;
  })();
  return predsFetchPromise;
}

// Bracket picks are private before the bracket lock: Firestore rules only
// let non-admins read their own doc until then, so a full collection read
// would be rejected. Try the full read whenever it can succeed (admin, or
// lock has passed), and fall back to just this player's own pick.
async function fetchAllBracketPicks() {
  const picks = {};
  if (isAdmin || isBracketLocked()) {
    try {
      const snap = await getDocs(collection(db, "bracketPicks"));
      snap.forEach(d => { picks[d.id] = d.data(); });
      return picks;
    } catch(e) {
      console.warn("[bracket] all-picks read unavailable, using own pick only:", e.code || e.message);
    }
  }
  try {
    const snap = await getDoc(doc(db, "bracketPicks", currentUser.uid));
    if (snap.exists()) picks[currentUser.uid] = snap.data();
  } catch(e) {
    console.warn("[bracket] own pick read failed:", e.code || e.message);
  }
  return picks;
}

// MOOZ FIFA total = match-score points + bracket-league points. Frozen
// players keep their admin-frozen combined total; the match/bracket split
// isn't stored for them, so both sub-columns show as unavailable.
function computeTotals(cache) {
  return cache.players.map(p => {
    if (p.frozen) return { ...p, matchPoints: null, bracketPoints: null, total: p.frozenScore || 0 };
    let matchPoints = 0;
    const myPreds = cache.preds[p.uid] || {};
    for (const [mid, pred] of Object.entries(myPreds)) {
      const result = allResults[mid];
      const match = MATCHES.find(m=>m.id===mid);
      if (match && result) matchPoints += calcTotalPoints(pred, result, match);
    }
    const bracketPoints = calcBracketPoints(cache.bracketPicks?.[p.uid], allResults, MATCHES, bracketTeamsOf);
    return { ...p, matchPoints, bracketPoints, total: matchPoints + bracketPoints };
  });
}

// ── RANK HISTORY ──
// For each completed match (in kickoff order), compute every player's
// cumulative total up to that point (match-score points plus any bracket
// points the completed match unlocked).
// Returns { labels: [...], series: { uid: [total, total, ...] } }.
function computeRankHistory(cache) {
  const completed = [...MATCHES]
    .filter(m => allResults[m.id])
    .sort((a,b) => new Date(a.date) - new Date(b.date));

  const labels = [];
  const series = {};
  cache.players.forEach(p => series[p.uid] = []);
  const running = {};
  cache.players.forEach(p => running[p.uid] = 0);

  completed.forEach((m, idx) => {
    cache.players.forEach(p => {
      if (p.frozen) return;
      const pred = cache.preds[p.uid]?.[m.id];
      if (pred) running[p.uid] += calcTotalPoints(pred, allResults[m.id], m);
      running[p.uid] += bracketMatchPoints(cache.bracketPicks?.[p.uid], m, allResults, MATCHES, bracketTeamsOf);
    });
    cache.players.forEach(p => series[p.uid].push(p.frozen ? (p.frozenScore || 0) : running[p.uid]));
    labels.push(`G${idx+1}`);
  });

  return { labels, series };
}

// Distinct hues for the non-selected (context) lines.
const RANK_LINE_COLORS = [
  "#e06c75","#61afef","#98c379","#c678dd","#e5c07b",
  "#56b6c2","#d19a66","#be5046","#7f9cf5","#f06595",
];

window.showRankHistory = function(uid) {
  if (!predsCache) return;
  const player = predsCache.players.find(p=>p.uid===uid);
  if (!player) return;
  const { labels, series } = computeRankHistory(predsCache);
  const ranks = series[uid] || [];
  document.getElementById("rankhist-title").textContent = `${player.name.toUpperCase()} — SCORE OVER TIME`;
  const body = document.getElementById("rankhist-body");
  if (ranks.length < 2) {
    body.innerHTML = `<div class="empty-state"><div class="empty-icon">📈</div><div class="empty-title">Not enough completed matches yet</div></div>`;
  } else {
    body.innerHTML = renderRankChart(labels, series, uid, predsCache.players);
  }
  document.getElementById("rankhist-overlay").classList.add("open");
};

window.closeRankHistory = function() {
  document.getElementById("rankhist-overlay").classList.remove("open");
};

// SVG line chart: Y-axis = cumulative score (higher = better), X-axis = game index.
function renderRankChart(labels, series, selectedUid, players) {
  const w = 600, h = 300;
  const padL = 40, padR = 34, padT = 16, padB = 32;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const allScores = Object.values(series).flat();
  const maxScore = Math.max(1, ...allScores);
  const n = labels.length;
  const x = i => padL + (n === 1 ? 0 : (i / (n-1)) * plotW);
  // Y: 0 at bottom, maxScore at top
  const y = s => padT + plotH - (s / maxScore) * plotH;

  // Y-axis ticks: 0 … maxScore, up to 6 ticks
  const tickCount = Math.min(6, maxScore + 1);
  const tickStep = Math.ceil(maxScore / (tickCount - 1));
  const ticks = [];
  for (let v = 0; v <= maxScore; v += tickStep) ticks.push(v);
  if (ticks[ticks.length-1] !== maxScore) ticks.push(maxScore);
  const yTicks = [...new Set(ticks)].map(v => `
    <line x1="${padL}" y1="${y(v)}" x2="${w-padR}" y2="${y(v)}" stroke="var(--border2)" stroke-width="1" />
    <text x="${padL-6}" y="${y(v)}" dy="4" text-anchor="end" font-size="11" fill="var(--text3)">${v}</text>
  `).join("");

  // X-axis labels
  const step = Math.max(1, Math.ceil(n / 10));
  const xLabels = labels.map((l,i) => i % step === 0 || i === n-1
    ? `<text x="${x(i)}" y="${h-padB+16}" text-anchor="middle" font-size="11" fill="var(--text3)">${l}</text>` : ""
  ).join("");

  // Context lines (faint), then selected line on top (bold + dots)
  const others = players.filter(p => p.uid !== selectedUid);
  const contextLines = others.map((p, idx) => {
    const scores = series[p.uid] || [];
    const pts = scores.map((s,i)=>`${x(i)},${y(s)}`).join(" ");
    const color = RANK_LINE_COLORS[idx % RANK_LINE_COLORS.length];
    return `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.5" opacity="0.35" />`;
  }).join("");

  const selScores = series[selectedUid] || [];
  const selPts = selScores.map((s,i)=>`${x(i)},${y(s)}`).join(" ");
  const selDots = selScores.map((s,i)=>`<circle cx="${x(i)}" cy="${y(s)}" r="3.5" fill="var(--accent)" />`).join("");
  const selLine = `<polyline points="${selPts}" fill="none" stroke="var(--accent)" stroke-width="2.5" />${selDots}`;

  // Legend
  const selName = players.find(p=>p.uid===selectedUid)?.name || "Selected";
  const legend = `<div class="rankhist-legend">
    <span class="rankhist-key"><span class="rankhist-swatch" style="background:var(--accent)"></span>${escapeHtml(selName)}</span>
    <span class="rankhist-key text-muted"><span class="rankhist-swatch" style="background:var(--text3);opacity:.4"></span>Other players</span>
  </div>`;

  // End-of-line initials with vertical stacking/collision avoidance
  const endX = x(n-1);
  const labelGap = 13;
  const labelEntries = players.map((p, idx) => {
    const scores = series[p.uid] || [];
    const endY = y(scores[scores.length-1]);
    const initials = (p.name || "?").trim().split(/\s+/).map(w=>w[0]).join("").slice(0,2).toUpperCase();
    return {
      uid: p.uid, initials, endY, labelY: endY,
      color: p.uid === selectedUid ? "var(--accent)" : RANK_LINE_COLORS[idx % RANK_LINE_COLORS.length],
      bold: p.uid === selectedUid,
    };
  }).sort((a,b) => a.endY - b.endY);
  for (let i = 1; i < labelEntries.length; i++) {
    if (labelEntries[i].labelY - labelEntries[i-1].labelY < labelGap)
      labelEntries[i].labelY = labelEntries[i-1].labelY + labelGap;
  }
  const maxY = padT + plotH;
  for (let i = labelEntries.length - 1; i > 0; i--) {
    if (labelEntries[i].labelY > maxY) {
      labelEntries[i].labelY = maxY - (labelEntries.length - 1 - i) * labelGap;
      if (labelEntries[i-1].labelY > labelEntries[i].labelY - labelGap)
        labelEntries[i-1].labelY = labelEntries[i].labelY - labelGap;
    } else break;
  }
  const endLabels = labelEntries.map(e => {
    const leader = Math.abs(e.labelY - e.endY) > 2
      ? `<line x1="${endX}" y1="${e.endY}" x2="${endX+4}" y2="${e.labelY}" stroke="${e.color}" stroke-width="1" opacity="0.5" />`
      : "";
    return `${leader}<text x="${endX+6}" y="${e.labelY}" dy="4" font-size="11" font-weight="${e.bold?700:500}" fill="${e.color}">${e.initials}</text>`;
  }).join("");

  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block" preserveAspectRatio="xMidYMid meet">
    ${yTicks}
    ${xLabels}
    ${contextLines}
    ${selLine}
    ${endLabels}
  </svg>${legend}`;
}

// ── STANDINGS ──
// ── DASHBOARD ──
// A per-player home view: overall leaderboard rank (reusing the exact same
// rankPlayers() output as the Table/header, so ranks can never disagree) plus
// win/draw/loss outcome accuracy for each knockout round. Everything is derived
// from already-loaded shared state — no new Firestore collection or listener.
const DASH_ACC_ROUNDS = [
  { code: "R32", label: "Round of 32" },
  { code: "R16", label: "Round of 16" },
  { code: "QF",  label: "Quarterfinal" },
  { code: "SF",  label: "Semifinal" },
  { code: "FIN", label: "Final" },
];

// Pure: win/draw/loss outcome from a score pair.
function getMatchOutcome(s1, s2) {
  if (s1 > s2) return "team1";
  if (s1 < s2) return "team2";
  return "draw";
}

// A result counts toward accuracy only when it carries a valid official
// regulation score for both teams (mirrors the app's `hasResult` gate — an
// empty/absent score is a match that simply hasn't been played yet).
function isEvaluableResult(r) {
  if (!r) return false;
  if (r.s1 === undefined || r.s1 === null || r.s1 === "" || r.s2 === undefined || r.s2 === null || r.s2 === "") return false;
  return Number.isFinite(Number(r.s1)) && Number.isFinite(Number(r.s2));
}

function dashHasScore(p) {
  return p && p.s1 !== undefined && p.s1 !== null && p.s1 !== "" && p.s2 !== undefined && p.s2 !== null && p.s2 !== "";
}

// Outcome accuracy for one knockout round, for the given prediction map.
// Denominator = matches in the round with a valid official result (so future
// unplayed matches don't drag accuracy down). A completed match with no
// prediction is evaluated and counts as incorrect. Regulation score only —
// never penalties or the advancing-team bonus.
function calcRoundAccuracy(code, preds) {
  const ms = MATCHES.filter(m => m.group === code);
  let completed = 0, correct = 0;
  ms.forEach(m => {
    const r = allResults[m.id];
    if (!isEvaluableResult(r)) return;
    completed++;
    const p = preds[m.id];
    if (dashHasScore(p) && getMatchOutcome(Number(p.s1), Number(p.s2)) === getMatchOutcome(Number(r.s1), Number(r.s2))) correct++;
  });
  return { code, scheduled: ms.length, completed, correct, pct: completed ? Math.round(correct / completed * 100) : null };
}

function dashOrdinal(n) {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// ── VERSUS: head-to-head comparison + catch-up scenarios ──
// Currently-selected opponent (module state, survives re-renders).
let versusOppUid = null;
// AI coach chat — ephemeral by design: histories live only in memory (keyed by
// opponent uid so switching rivals keeps each thread) and vanish on refresh.
let versusChatHistories = {};
let versusChatBusy = false;
let versusChatRemaining = null; // last-known daily quota, reported by the server

// Best-case points a single match can still yield to an OPEN pick (the player
// may still pick optimally): regulation 45, plus for knockout the advance bonus
// and the 45 penalty leg — the penalty leg is only reachable via a draw pick,
// so this is a labelled upper bound.
function perMatchMax(group) {
  return 45 + (isKoScored(group) ? winnerBonusFor(group) + 45 : 0);
}
// Best case for a FIXED (locked) pick: an exact scoreline gives 45; knockout
// adds the advance bonus (best case the pick is right) and the 45 penalty leg
// only if the pick itself is a draw. No pick → 0.
function lockedMatchMax(pred, group) {
  if (!dashHasScore(pred)) return 0;
  let m = 45;
  if (isKoScored(group)) {
    m += winnerBonusFor(group);
    if (Number(pred.s1) === Number(pred.s2)) m += 45;
  }
  return m;
}
// Ceiling a player can still earn from match m (0 once it has a result).
function matchRemainingCeiling(uid, m) {
  if (isEvaluableResult(allResults[m.id])) return 0;
  const pred = predsCache?.preds?.[uid]?.[m.id];
  return isLocked(m) ? lockedMatchMax(pred, m.group) : perMatchMax(m.group);
}
// Bracket-league points a player can still win from one match. Only counts when
// the match still awards bracket points (R16/QF/SF/FIN), is undecided, the player
// holds a pick for it, AND that pick can still win it — i.e. once the two
// participants are known the picked team must be one of them ("their team has
// reached the final"); while they're unknown we stay optimistic. So an already-
// eliminated champion pick no longer inflates the ceiling.
function bracketMatchCeiling(uid, m) {
  const pts = BRACKET_ROUND_POINTS[m.group];
  if (!pts) return 0;
  const bp = predsCache?.bracketPicks?.[uid];
  if (!bp) return 0;
  if (getActualWinner(m.id, allResults, MATCHES, bracketTeamsOf) != null) return 0;
  const pick = pickedWinnerFor(bp, m);
  if (!pick) return 0;
  const { t1, t2 } = resolveMatchTeamNames(m, allResults[m.id]);
  const resolved = isRealTeamName(t1) && isRealTeamName(t2);
  if (resolved && pick !== t1 && pick !== t2) return 0; // picked team didn't reach this match
  return pts;
}
function playerMaxRemaining(uid) {
  let total = 0;
  MATCHES.forEach(m => { total += matchRemainingCeiling(uid, m) + bracketMatchCeiling(uid, m); });
  return total;
}
// A player's pick for a match as display text, e.g. "2–1 · France".
function versusPickLabel(uid, m) {
  const pred = predsCache?.preds?.[uid]?.[m.id];
  if (!dashHasScore(pred)) return "—";
  let s = `${pred.s1}–${pred.s2}`;
  if (isKoScored(m.group)) {
    const { t1, t2 } = resolveMatchTeamNames(m, allResults[m.id]);
    const { team } = resolveAdvancingPick(pred, t1, t2);
    if (team) s += ` · ${team}`;
  }
  return s;
}
// Head-to-head model vs one opponent. Totals come from the same rankPlayers()
// the Table uses, so they can never disagree. The verdict uses one-sided
// best-case/worst-case bounds — optimistic ceilings only ever make the hard
// "guaranteed"/"out of reach" claims MORE conservative, so they stay honest.
function buildVersusModel(oppUid) {
  const { sorted, ranks } = rankPlayers(predsCache);
  const meIdx = sorted.findIndex(p => p.uid === currentUser.uid);
  const oppIdx = sorted.findIndex(p => p.uid === oppUid);
  if (meIdx === -1 || oppIdx === -1) return null;
  const me = sorted[meIdx], opp = sorted[oppIdx];
  const gap = opp.total - me.total; // > 0 means I trail
  const myMaxRemaining = playerMaxRemaining(currentUser.uid);
  const oppMaxRemaining = playerMaxRemaining(oppUid);

  let verdictKind, verdictText;
  if (me.total >= opp.total + oppMaxRemaining) {
    verdictKind = "ahead";
    verdictText = `Guaranteed ahead of ${opp.name} — they can't catch you even with a perfect run.`;
  } else if (me.total + myMaxRemaining < opp.total) {
    verdictKind = "out";
    verdictText = `Out of reach — even a perfect run leaves you ${opp.total - (me.total + myMaxRemaining)} short of ${opp.name}.`;
  } else if (gap > 0) {
    verdictKind = "catchable";
    verdictText = `Still catchable — you trail ${opp.name} by ${gap}, with up to ${myMaxRemaining} pts still available (best case).`;
  } else if (gap === 0) {
    verdictKind = "catchable";
    verdictText = `Dead level with ${opp.name} — it's yours to win from here.`;
  } else {
    verdictKind = "catchable";
    verdictText = `Ahead of ${opp.name} by ${-gap}, but they can still pass you (up to ${oppMaxRemaining} pts left for them).`;
  }

  const rows = MATCHES
    .filter(m => !isEvaluableResult(allResults[m.id]))
    .map(m => {
      const open = !isLocked(m);
      const myBracket = bracketMatchCeiling(currentUser.uid, m);
      const oppBracket = bracketMatchCeiling(oppUid, m);
      const myCeil = matchRemainingCeiling(currentUser.uid, m) + myBracket;
      const oppCeil = matchRemainingCeiling(oppUid, m) + oppBracket;
      const myRaw = predsCache?.preds?.[currentUser.uid]?.[m.id];
      const oppRaw = predsCache?.preds?.[oppUid]?.[m.id];
      // Another player's pick is CONFIDENTIAL until the match locks (same
      // boundary as the Picks tab) — never surface it, or whether it matches
      // ours, while the match is still open.
      const samePick = !open && dashHasScore(myRaw) && dashHasScore(oppRaw)
        && Number(myRaw.s1) === Number(oppRaw.s1) && Number(myRaw.s2) === Number(oppRaw.s2);
      const { t1, t2 } = resolveMatchTeamNames(m, allResults[m.id]);
      let action;
      if (!open) action = samePick ? `Locked — same pick, gap can't move here` : `Locked`;
      else if (!dashHasScore(myRaw)) action = `Make a pick`;
      else action = `Picked ✓ — up to ${perMatchMax(m.group)} pts`;
      return { label: `${t1} v ${t2}`, round: m.group, open, swing: !samePick, myBracket,
        myPick: versusPickLabel(currentUser.uid, m),
        oppPick: open ? "🔒 hidden until lock" : versusPickLabel(oppUid, m),
        myCeil, oppCeil, action };
    })
    .sort((a, b) => b.myCeil - a.myCeil);

  return { me, opp, meRank: ranks[meIdx], oppRank: ranks[oppIdx], gap, myMaxRemaining, oppMaxRemaining, verdictKind, verdictText, rows };
}

// Builds the Versus section HTML (empty string if it can't be shown yet).
function renderVersusSection() {
  if (!predsCache) return "";
  const { sorted, ranks } = rankPlayers(predsCache);
  const meIdx = sorted.findIndex(p => p.uid === currentUser.uid);
  const others = sorted.filter(p => p.uid !== currentUser.uid);
  if (meIdx === -1 || !others.length) {
    return `<section class="dig-dash-versus" aria-label="Versus">
      <h2 class="dig-dash-acc-title">Versus</h2>
      <div class="dig-dash-sub">${meIdx === -1 ? "Your rank is being calculated…" : "No one else to compare with yet."}</div>
    </section>`;
  }
  if (!(versusOppUid && versusOppUid !== currentUser.uid && sorted.some(p => p.uid === versusOppUid))) {
    versusOppUid = meIdx > 0 ? sorted[meIdx - 1].uid : (sorted[meIdx + 1] ? sorted[meIdx + 1].uid : others[0].uid);
  }
  const vm = buildVersusModel(versusOppUid);
  if (!vm) return "";

  const opts = others.map(p => {
    const r = ranks[sorted.findIndex(s => s.uid === p.uid)];
    return `<option value="${p.uid}"${p.uid === versusOppUid ? " selected" : ""}>#${r} · ${escapeHtml(p.name)} · ${p.total} pts</option>`;
  }).join("");
  const gapChip = vm.gap > 0 ? `You trail by ${vm.gap}` : vm.gap < 0 ? `You lead by ${-vm.gap}` : "Level";

  // The match-by-match Versus rows table is intentionally hidden — the
  // board + verdict + SME Mooz chat cover the head-to-head story. (The
  // rows model still feeds the chat context via buildVersusModel.)
  return `<section class="dig-dash-versus" aria-label="Versus — compare and plan how to catch a rival">
    <div class="dig-dash-acc-summary"><div>
      <h2 class="dig-dash-acc-title">Versus</h2>
      <div class="dig-dash-sub">Compare and plan how to catch someone</div>
    </div></div>
    <label class="dig-versus-label" for="dig-versus-opp">Compare against</label>
    <select id="dig-versus-opp" class="dig-versus-select" onchange="setVersusOpp(this.value)">${opts}</select>
    <div class="dig-versus-board">
      <div class="dig-versus-side is-me"><span class="dig-versus-who">You</span><span class="dig-versus-pts">${vm.me.total}</span><span class="dig-versus-rank">#${vm.meRank}</span></div>
      <div class="dig-versus-gap">${escapeHtml(gapChip)}</div>
      <div class="dig-versus-side"><span class="dig-versus-who">${escapeHtml(vm.opp.name)}</span><span class="dig-versus-pts">${vm.opp.total}</span><span class="dig-versus-rank">#${vm.oppRank}</span></div>
    </div>
    <div class="dig-versus-verdict is-${vm.verdictKind}">${escapeHtml(vm.verdictText)}</div>
    <button class="btn btn-secondary dig-chat-open" onclick="openVersusChat()">🤖 Ask SME Mooz</button>
  </section>`;
}

// ── CONTRIBUTIONS & PRIZES (league info shown on the Dashboard) ──
// Amounts are structured so the per-currency pool totals are computed, not
// hand-maintained.
const LEAGUE_CONTRIBUTIONS = [
  { name: "Player One",   currency: "USD", value: 100 },
  { name: "Player Two",   currency: "INR", value: 10000 },
  { name: "Player Three", currency: "USD", value: 105 },
  { name: "Player Four",  currency: "INR", value: 10000 },
  { name: "Player Five",  currency: "INR", value: 10000 },
  { name: "Player Six",   currency: "USD", value: 105 },
  { name: "Player Seven", currency: "USD", value: 105 },
];
const LEAGUE_PRIZES = [
  { place: "🥇 1st", rank: 1, amount: "$360 USD" },
  { place: "🥈 2nd", rank: 2, amount: "₹20,000 INR" },
  { place: "🥉 3rd", rank: 3, amount: "$140 USD" },
];

function formatMoney(currency, value) {
  return currency === "USD" ? `$${value.toLocaleString("en-US")} USD`
                            : `₹${value.toLocaleString("en-IN")} INR`;
}

// Players at a given final leaderboard rank (ties share a rank, so this
// can return several names).
function namesAtRank(rank) {
  if (!predsCache) return "";
  const { sorted, ranks } = rankPlayers(predsCache);
  return sorted.filter((p, i) => ranks[i] === rank).map(p => p.name).join(" / ");
}

// Celebration banner at the top of the Dashboard: personalized for the
// three prize winners, a general cheer for everyone else.
function renderCongratsBanner() {
  if (!predsCache) return "";
  const { sorted, ranks } = rankPlayers(predsCache);
  const meIdx = sorted.findIndex(p => p.uid === currentUser.uid);
  const myRank = meIdx === -1 ? null : ranks[meIdx];
  const prize = LEAGUE_PRIZES.find(p => p.rank === myRank);
  if (prize) {
    const placeWord = myRank === 1 ? "FIRST" : myRank === 2 ? "SECOND" : "THIRD";
    const medal = myRank === 1 ? "🥇" : myRank === 2 ? "🥈" : "🥉";
    return `<section class="dig-congrats is-winner" aria-label="Congratulations">
      <div class="dig-congrats-medal">${medal}</div>
      <div class="dig-congrats-title">CONGRATULATIONS!</div>
      <div class="dig-congrats-text">You finished <strong>${placeWord}</strong> in MOOZ FIFA 2026 and win <strong>${escapeHtml(prize.amount)}</strong>! 🎉</div>
    </section>`;
  }
  const podium = LEAGUE_PRIZES
    .map(p => { const n = namesAtRank(p.rank); return n ? `${p.place.split(" ")[0]} ${escapeHtml(n)}` : ""; })
    .filter(Boolean).join(" · ");
  return `<section class="dig-congrats" aria-label="Congratulations">
    <div class="dig-congrats-title">🏆 CONGRATULATIONS TO ALL THE WINNERS!</div>
    ${podium ? `<div class="dig-congrats-text">${podium}</div>` : ""}
  </section>`;
}

function renderPrizesSection() {
  const prizeRows = LEAGUE_PRIZES.map(p => {
    const holder = namesAtRank(p.rank);
    return `
    <tr><td>${escapeHtml(p.place)}${holder ? `<span class="dig-prize-name">${escapeHtml(holder)}</span>` : ""}</td>
      <td class="dig-money">${escapeHtml(p.amount)}</td></tr>`;
  }).join("");
  return `<section class="dig-dash-versus" aria-label="Prizes">
    <div class="dig-dash-acc-summary"><div>
      <h2 class="dig-dash-acc-title">Prizes</h2>
      <div class="dig-dash-sub">Final results — congratulations to the winners! 🏆</div>
    </div></div>
    <table class="dig-contrib-table" style="margin-top:10px">
      <thead><tr><th>Place · Winner</th><th style="text-align:right">Prize</th></tr></thead>
      <tbody>${prizeRows}</tbody>
    </table>
  </section>`;
}

function renderContributionsSection() {
  const contribRows = LEAGUE_CONTRIBUTIONS.map(c => `
    <tr><td>${escapeHtml(c.name)}</td><td class="dig-money">${escapeHtml(formatMoney(c.currency, c.value))}</td></tr>`).join("");
  const totals = LEAGUE_CONTRIBUTIONS.reduce((t, c) => {
    t[c.currency] = (t[c.currency] || 0) + c.value;
    return t;
  }, {});
  const totalRow = `
    <tr class="dig-contrib-total"><td>Total pool</td>
      <td class="dig-money">${escapeHtml(formatMoney("USD", totals.USD || 0))} + ${escapeHtml(formatMoney("INR", totals.INR || 0))}</td></tr>`;
  return `<section class="dig-dash-versus" aria-label="Contributions">
    <div class="dig-dash-acc-summary"><div>
      <h2 class="dig-dash-acc-title">Contributions</h2>
      <div class="dig-dash-sub">The pool that funded the prizes</div>
    </div></div>
    <table class="dig-contrib-table" style="margin-top:10px">
      <thead><tr><th>Contributor</th><th style="text-align:right">Contribution</th></tr></thead>
      <tbody>${contribRows}${totalRow}</tbody>
    </table>
  </section>`;
}

window.setVersusOpp = function(uid) { versusOppUid = uid; renderDashboard(); };

// ── VERSUS AI COACH CHAT ──
// The chat modal lives in static index.html markup (outside the dashboard
// container), so the full-innerHTML dashboard re-renders triggered by live
// Firestore snapshots never wipe the transcript or a half-typed message.

// Compact head-to-head snapshot sent to the versusChat Cloud Function. Rows
// are capped to bound token cost; the server also enforces a size limit.
function buildVersusChatContext(vm) {
  return {
    me: { name: vm.me.name, total: vm.me.total, rank: vm.meRank },
    opponent: { name: vm.opp.name, total: vm.opp.total, rank: vm.oppRank },
    gap: vm.gap,
    myMaxRemaining: vm.myMaxRemaining,
    oppMaxRemaining: vm.oppMaxRemaining,
    verdict: vm.verdictText,
    // CONFIDENTIALITY: other players' picks are never sent to the AI — only
    // the player's own picks plus both sides' numeric ceilings. (The server
    // additionally strips any oppPick/picksDiffer fields as defense in depth.)
    remainingMatches: vm.rows.slice(0, 20).map(r => ({
      match: r.label, round: r.round, open: r.open,
      myPick: r.myPick,
      myMaxPts: r.myCeil, oppMaxPts: r.oppCeil, myBracketPts: r.myBracket,
    })),
  };
}

// Escape FIRST, then markdown-lite: **bold** and line breaks. Never feed raw
// model output (or user text) into innerHTML unescaped.
function formatChatText(s) {
  return escapeHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\n/g, "<br>");
}

function renderVersusChatMessages() {
  const el = document.getElementById("dig-chat-messages");
  if (!el) return;
  const hist = versusChatHistories[versusOppUid] || [];
  let html = hist.length
    ? hist.map(m => `<div class="dig-chat-msg is-${m.role}">${formatChatText(m.content)}</div>`).join("")
    : `<div class="dig-chat-empty">Ask how to defend your lead or close the gap — SME Mooz sees your picks, both players' point ceilings and the remaining schedule. Other players' picks stay confidential.</div>`;
  if (versusChatBusy) html += `<div class="dig-chat-msg is-assistant is-typing">Thinking…</div>`;
  el.innerHTML = html;
  el.scrollTop = el.scrollHeight;
}

function renderVersusChatQuota() {
  const el = document.getElementById("dig-chat-quota");
  if (!el) return;
  el.textContent = versusChatRemaining == null
    ? "" : `${versusChatRemaining} of 50 AI messages left today`;
}

// The chat opens as a FULL-SCREEN page. A history entry is pushed on open
// so the phone/browser back button (and the ← header button, which just
// calls history.back()) naturally navigates back to the dashboard.
function isVersusChatOpen() {
  return document.getElementById("dig-chat-overlay")?.classList.contains("open");
}

function hideVersusChat() {
  document.getElementById("dig-chat-overlay").classList.remove("open");
  document.body.style.overflow = "";
}

window.openVersusChat = function() {
  if (!versusOppUid || !predsCache) return;
  const opp = predsCache.players.find(p => p.uid === versusOppUid);
  document.getElementById("dig-chat-title").textContent =
    `SME MOOZ — YOU VS ${(opp?.name || "RIVAL").toUpperCase()}`;
  renderVersusChatMessages();
  renderVersusChatQuota();
  document.getElementById("dig-chat-overlay").classList.add("open");
  document.body.style.overflow = "hidden";
  if (!history.state?.smeChat) history.pushState({ smeChat: true }, "");
  document.getElementById("dig-chat-input").focus();
};

window.closeVersusChat = function() {
  // Route through history so the back stack stays consistent; the popstate
  // handler does the actual hiding. Fall back to hiding directly if our
  // history entry isn't on top (e.g. after a reload while open).
  if (history.state?.smeChat) history.back();
  else hideVersusChat();
};

window.addEventListener("popstate", () => {
  if (isVersusChatOpen() && !history.state?.smeChat) hideVersusChat();
});

window.sendVersusChat = async function(ev) {
  ev.preventDefault();
  const input = document.getElementById("dig-chat-input");
  const text = input.value.trim();
  if (!text || versusChatBusy) return;
  const opp = versusOppUid;
  const vm = buildVersusModel(opp);
  if (!vm) { toast("Head-to-head data isn't ready yet", "error"); return; }

  const hist = (versusChatHistories[opp] ||= []);
  hist.push({ role: "user", content: text });
  input.value = "";
  versusChatBusy = true;
  const sendBtn = document.getElementById("dig-chat-send");
  sendBtn.disabled = true;
  renderVersusChatMessages();
  try {
    const res = await httpsCallable(fns, "versusChat")({
      messages: hist.slice(-20),
      versusContext: buildVersusChatContext(vm),
    });
    hist.push({ role: "assistant", content: res.data.reply });
    versusChatRemaining = res.data.remaining;
  } catch (e) {
    // Roll back the unanswered user turn so the history the server validates
    // stays alternating, and let the player retry without retyping.
    hist.pop();
    input.value = text;
    toast(e.message || "AI request failed", "error", 6000);
  } finally {
    versusChatBusy = false;
    sendBtn.disabled = false;
    renderVersusChatMessages();
    renderVersusChatQuota();
  }
};

// Derives the whole Dashboard view model from shared state. Kept free of DOM
// work so the numbers are easy to reason about in isolation.
function buildDashboardViewModel() {
  const cache = predsCache;
  const { sorted, ranks } = rankPlayers(cache);
  const idx = sorted.findIndex(p => p.uid === currentUser.uid);
  const me = idx >= 0 ? sorted[idx] : null;
  const rank = idx >= 0 ? ranks[idx] : null;
  const total = me ? me.total : 0;
  const totalPlayers = sorted.length;
  const tiedCount = rank != null ? ranks.filter(r => r === rank).length : 0;
  const behindFirst = sorted.length ? sorted[0].total - total : 0;
  const completedAny = MATCHES.filter(m => isEvaluableResult(allResults[m.id])).length;
  const name = (me && me.name) || playerData?.name || currentUser.displayName || currentUser.email || "Player";

  let message;
  if (completedAny === 0) message = "No completed matches yet";
  else if (rank == null) message = "Not on the leaderboard";
  else if (rank === 1 && tiedCount === 1) message = "You are leading the league";
  else if (tiedCount > 1) message = `Tied for ${dashOrdinal(rank)} place`;
  else if (behindFirst > 0) message = `${behindFirst} ${behindFirst === 1 ? "point" : "points"} behind 1st place`;
  else message = `${dashOrdinal(rank)} place`;

  const rounds = DASH_ACC_ROUNDS.map(r => ({ ...r, ...calcRoundAccuracy(r.code, allPredictions) }));
  const koCompleted = rounds.reduce((s, r) => s + r.completed, 0);
  const koCorrect = rounds.reduce((s, r) => s + r.correct, 0);
  const koPct = koCompleted ? Math.round(koCorrect / koCompleted * 100) : null;

  // Strongest completed round: highest %, tie-broken by most matches evaluated.
  let bestCode = null, best = null;
  rounds.forEach(r => {
    if (!r.completed) return;
    if (!best || r.pct > best.pct || (r.pct === best.pct && r.completed > best.completed)) { best = r; bestCode = r.code; }
  });

  return { name, rank, total, totalPlayers, tiedCount, message, rounds, koCompleted, koCorrect, koPct, bestCode };
}

function renderDashboard() {
  const el = document.getElementById("dashboard-content");
  if (!el) return;
  if (!predsCache) { loadDashboard(); return; }
  const vm = buildDashboardViewModel();

  const rankStr = vm.rank == null ? "—" : `#${vm.rank}`;
  const heroLabel = vm.rank == null ? "Your rank is being calculated" : `Rank ${vm.rank} of ${vm.totalPlayers} players, ${vm.total} points`;

  // Final-standings layout: congrats banner, prizes, rank hero, then
  // contributions. The Versus section (and its match planner) is retired
  // now that the league is decided.
  el.innerHTML = `
    ${renderCongratsBanner()}

    ${renderPrizesSection()}

    <section class="dig-dash-hero" aria-label="Overall rank">
      <div class="dig-dash-eyebrow">Your Overall Rank</div>
      <div class="dig-dash-hero-name">${escapeHtml(vm.name)}</div>
      <div class="dig-dash-rank-row" aria-label="${escapeHtml(heroLabel)}">
        <span class="dig-dash-rank">${rankStr}</span>
        <span class="dig-dash-rank-of">of ${vm.totalPlayers} player${vm.totalPlayers === 1 ? "" : "s"}</span>
      </div>
      <div class="dig-dash-hero-meta">
        <span class="dig-dash-badge">MOOZ FIFA</span>
        <span class="dig-dash-score">${vm.total} PTS</span>
      </div>
      <div class="dig-dash-msg">${escapeHtml(vm.message)}</div>
    </section>

    ${renderContributionsSection()}`;
}

function renderDashboardIfVisible() {
  if (!document.getElementById("page-dashboard")?.classList.contains("active")) return;
  if (predsCache) renderDashboard();
  else loadDashboard();
}

async function loadDashboard(force = false) {
  const el = document.getElementById("dashboard-content");
  if (!el) return;
  if (!predsCache || force) el.innerHTML = '<div class="loading"><div class="spinner"></div><div class="loading-text">Calculating your rank…</div></div>';
  try {
    await fetchAllPlayerPreds(force);
  } catch (e) {
    el.innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div><div class="empty-title">Couldn't load your dashboard</div><div class="text-muted text-sm">${escapeHtml(e.message)}</div></div>`;
    return;
  }
  renderDashboard();
}

function renderStandingsIfVisible() {
  if (!document.getElementById("page-standings").classList.contains("active")) return;
  if (predsCache) renderStandingsContent(); // recompute from cache, no refetch
  else loadStandings();
}

window.refreshStandings = function() { loadStandings(true); };

async function loadStandings(force = false) {
  const el = document.getElementById("standings-content");
  if (!predsCache || force) el.innerHTML='<div class="loading"><div class="spinner"></div></div>';
  try {
    await fetchAllPlayerPreds(force);
  } catch(e) {
    el.innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div><div class="empty-title">Couldn't load standings</div><div class="text-muted text-sm">${e.message}</div></div>`;
    return;
  }
  renderStandingsContent();
}

async function updateHeaderStats() {
  const ptsEl = document.getElementById("hdr-points");
  const rankEl = document.getElementById("hdr-rank");
  if (!ptsEl || !currentUser) return;
  try {
    const cache = await fetchAllPlayerPreds();
    const { sorted, ranks } = rankPlayers(cache);
    const idx = sorted.findIndex(p => p.uid === currentUser.uid);
    if (idx === -1) return;
    ptsEl.textContent = `${sorted[idx].total} PTS`;
    rankEl.textContent = `#${ranks[idx]}`;
  } catch(e) { console.error("[header] stats failed", e); }
}

// Players tied on points (and payment status) share the same rank; the
// next distinct total resumes at i+1 (standard competition ranking).
function rankPlayers(cache) {
  const sorted = computeTotals(cache).sort((a,b)=> b.total - a.total);
  let prevRank = 0, prevTotal = null;
  const ranks = sorted.map((p,i) => {
    const rank = p.total === prevTotal ? prevRank : i+1;
    prevRank = rank; prevTotal = p.total;
    return rank;
  });
  return { sorted, ranks };
}

function renderStandingsContent() {
  const el = document.getElementById("standings-content");
  const { sorted, ranks } = rankPlayers(predsCache);
  if (!sorted.length) { el.innerHTML='<div class="empty-state"><div class="empty-icon">👥</div><div class="empty-title">No players yet</div></div>'; return; }

  el.innerHTML = `<table class="standings-table">
    <thead><tr><th>#</th><th>Player</th><th style="text-align:right">Match</th><th style="text-align:right">Bracket</th><th style="text-align:right">Total</th></tr></thead>
    <tbody>${sorted.map((p,i)=>{
      const r = ranks[i];
      // Frozen players carry a combined frozen total with no stored split.
      const matchCell = p.matchPoints == null ? '—' : p.matchPoints;
      const bracketCell = p.bracketPoints == null ? '—' : p.bracketPoints;
      return `
      <tr class="rank-${r}${p.uid===currentUser.uid?' me':''}">
        <td class="rank-num">${r===1?"🥇":r===2?"🥈":r===3?"🥉":r}</td>
        <td class="player-row-name${/whore\s*mooz/i.test(p.name)?" sponsor-name":""}${p.frozen?" frozen-name":""}" onclick="showRankHistory('${p.uid}')">${escapeHtml(p.name)}${p.uid===currentUser.uid?` <span class="chip" style="font-size:10px;vertical-align:middle">you</span>`:""}${/whore\s*mooz/i.test(p.name)?` <span class="chip sponsor-chip">★ SPONSOR</span>`:""}${p.frozen?` <span class="chip" title="Score frozen by admin">❄️ FROZEN</span>`:""}</td>
        <td class="pts-col pts-sub" style="text-align:right">${matchCell}</td>
        <td class="pts-col pts-sub" style="text-align:right">${bracketCell}</td>
        <td class="pts-col pts-total" style="text-align:right">${p.total}</td>
      </tr>`;}).join("")}
    </tbody></table>`;
}

// ── BRACKET LEAGUE ──
// A separate competition on top of match predictions: pick the winner of
// every knockout match from the Round of 16 down to the champion, all
// before the first R16 kickoff. R16 winner 25 · QF winner 50 · SF winner
// 75 · champion 150 — max 700 (no 3rd-place game). Picks live in
// bracketPicks/{uid}; the pure scoring/validation logic is in /bracket.mjs.

// Adapter for the bracket lib: resolve a match slot's real team names the
// same way the rest of the app does (result doc → resolved-bracket docs →
// seed map → raw data, with seed codes shown as "TBD").
function bracketTeamsOf(m, result) {
  return resolveMatchTeamNames(m, result);
}

function isBracketLocked() {
  const lockAt = getBracketLockTime(MATCHES);
  return lockAt ? Date.now() >= lockAt.getTime() : false;
}

function canEditBracket() {
  return !isBracketLocked() || isAdmin;
}

function draftFromSaved(saved) {
  return {
    r16Winners: { ...(saved?.r16Winners || {}) },
    qfWinners: { ...(saved?.qfWinners || {}) },
    sfWinners: { ...(saved?.sfWinners || {}) },
    champion: saved?.champion || null,
  };
}

// The bracket currently being built — the admin's own, or (in admin edit mode)
// the target player's. Everything downstream (draft, dirty check, save) routes
// through these so the same builder UI serves both.
function activeBracketUid() { return adminBracketTargetUid || currentUser.uid; }
function activeSavedBracket() {
  return adminBracketTargetUid ? (predsCache?.bracketPicks?.[adminBracketTargetUid] || null) : myBracketSaved;
}
function activeBracketName() {
  if (!adminBracketTargetUid) return null;
  return predsCache?.players?.find(p => p.uid === adminBracketTargetUid)?.name
    || allPlayers?.[adminBracketTargetUid]?.name || "player";
}

function getBracketDraft() {
  if (adminBracketTargetUid) {
    if (!adminBracketDraft) adminBracketDraft = draftFromSaved(activeSavedBracket());
    return adminBracketDraft;
  }
  if (!bracketDraft) bracketDraft = draftFromSaved(myBracketSaved);
  return bracketDraft;
}

function bracketDraftDirty() {
  return JSON.stringify(getBracketDraft()) !== JSON.stringify(draftFromSaved(activeSavedBracket()));
}

// Real team names for every R16 slot — the base of all bracket validation.
function resolvedR16TeamMap() {
  const map = {};
  for (const m of getBracketRounds(MATCHES).r16) {
    map[m.id] = resolveMatchTeamNames(m, allResults[m.id]);
  }
  return map;
}

function renderBracketIfVisible() {
  if (predsCache && document.getElementById("page-bracket")?.classList.contains("active")) {
    renderBracketContent();
  }
}

async function loadBracket(force = false) {
  const el = document.getElementById("bracket-content");
  if (!predsCache || force) el.innerHTML = '<div class="loading"><div class="spinner"></div><div class="loading-text">Loading bracket…</div></div>';
  try {
    await fetchAllPlayerPreds(force);
  } catch(e) {
    el.innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div><div class="empty-title">Couldn't load the bracket</div><div class="text-muted text-sm">${e.message}</div></div>`;
    return;
  }
  renderBracketContent();
}
window.refreshBracket = () => loadBracket(true);

// One tappable team row inside a bracket-tree match card. `team` may be
// null (upstream pick missing) or "TBD" (slot not resolved yet) — both
// render as a disabled shield row, like broadcast bracket graphics.
function btreeTeamRow(matchId, team, selected, editable, actual, placeholder) {
  if (!team || team === "TBD") {
    return `<button type="button" class="btree-team is-tbd" disabled><span class="btree-flag">🛡️</span><span class="btree-team-name">${placeholder}</span></button>`;
  }
  const isSel = selected === team;
  let cls = 'btree-team' + (isSel ? ' is-selected' : '');
  if (isSel && actual) cls += team === actual ? ' is-correct' : ' is-wrong';
  const attrs = editable && !bracketSaving
    ? ` onclick="bracketSelect('${matchId}', ${escapeHtml(JSON.stringify(team))})"`
    : ' disabled';
  return `<button type="button" class="${cls}"${attrs}>
    <span class="btree-flag">${FLAGS[team] || '🛡️'}</span>
    <span class="btree-team-name">${escapeHtml(team)}</span>
    ${isSel ? '<span class="btree-check">✓</span>' : ''}
  </button>`;
}

// One bracket-tree match card: micro meta row + the two candidate rows +
// the actual winner once a result is in.
function btreeCard(m, candidates, selected, editable, placeholder) {
  const actual = getActualWinner(m.id, allResults, MATCHES, bracketTeamsOf);
  const rows = candidates.map(team => btreeTeamRow(m.id, team, selected, editable, actual, placeholder)).join('');
  const actualNote = actual ? `<span class="btree-winner">→ winner: ${escapeHtml(actual)}</span>` : '';
  return `<div class="btree-card${selected ? ' is-picked' : ''}">
    <div class="btree-card-meta"><span>${formatDate(m.date)}</span></div>
    ${rows}
    ${actualNote}
  </div>`;
}

// Graphical knockout tree: one column per round (R16 → champion) with
// elbow connectors, horizontally scrollable on small screens. Equal-height
// flex cells per column keep every match centered between its two feeders,
// so the CSS elbows always meet. Rounds use TREE order (walked down from
// the final), not kickoff order — kickoff order would draw connectors to
// the wrong neighbours (e.g. QF #98 kicks off before #99 but is fed by
// the other side of the draw).
function renderMyBracketRounds(pick, editable) {
  const { r16, qf, sf, fin } = getBracketTreeOrder(MATCHES);
  const r16Teams = resolvedR16TeamMap();

  const cell = (inner, mods = '') => `<div class="btree-cell${mods}">${inner}</div>`;
  const col = (title, pts, cells) => `
    <div class="btree-round">
      <div class="btree-round-head">${title}${pts ? ` <span class="bracket-round-pts">+${pts}</span>` : ''}</div>
      <div class="btree-cells">${cells}</div>
    </div>`;

  const r16Cells = r16.map(m => {
    const { t1, t2 } = r16Teams[m.id];
    return cell(btreeCard(m, [t1, t2], pick.r16Winners?.[m.id] || null, editable, 'TBD'), ' has-out');
  }).join('');

  const qfCells = qf.map(m => {
    const cands = feederMatchIds(m).map(id => pick.r16Winners?.[id] || null);
    return cell(btreeCard(m, cands, pick.qfWinners?.[m.id] || null, editable, 'Pick R16'), ' has-in has-out');
  }).join('');

  const sfCells = sf.map(m => {
    const cands = feederMatchIds(m).map(id => pick.qfWinners?.[id] || null);
    return cell(btreeCard(m, cands, pick.sfWinners?.[m.id] || null, editable, 'Pick QF'), ' has-in has-out');
  }).join('');

  const finCell = fin
    ? cell(btreeCard(fin, feederMatchIds(fin).map(id => pick.sfWinners?.[id] || null), pick.champion || null, editable, 'Pick SF'), ' has-in has-out-straight')
    : '';

  const champInner = pick.champion
    ? `<div class="btree-champ">🏆 <span>${FLAGS[pick.champion] ? FLAGS[pick.champion] + ' ' : ''}${escapeHtml(pick.champion)}</span></div>`
    : `<div class="btree-champ is-empty">🏆 <span>TBD</span></div>`;
  const champCell = cell(champInner, ' has-in');

  return `<div class="btree-scroll">
    <div class="btree">
      ${col('ROUND OF 16', BRACKET_ROUND_POINTS.R16, r16Cells)}
      ${col('QUARTER-FINALS', BRACKET_ROUND_POINTS.QF, qfCells)}
      ${col('SEMI-FINALS', BRACKET_ROUND_POINTS.SF, sfCells)}
      ${col('FINAL', BRACKET_ROUND_POINTS.FIN, finCell)}
      ${col('CHAMPION', null, champCell)}
    </div>
  </div>
  <p class="text-muted text-sm btree-scroll-hint">Swipe / scroll sideways to reach the later rounds →</p>`;
}

window.bracketSelect = function(matchId, team) {
  if (!canEditBracket()) { toast("The bracket is locked — picks can no longer be changed", "error"); return; }
  const match = MATCHES.find(m => m.id === matchId);
  if (!match) return;
  const draft = getBracketDraft();
  if (match.group === "R16") draft.r16Winners[matchId] = team;
  else if (match.group === "QF") draft.qfWinners[matchId] = team;
  else if (match.group === "SF") draft.sfWinners[matchId] = team;
  else if (match.group === "FIN") draft.champion = team;
  else return;

  // Changing an earlier pick invalidates any downstream pick that no
  // longer comes from a feeding winner — clear those so an impossible
  // path can never be drafted, let alone saved.
  const { qf, sf, fin } = getBracketRounds(MATCHES);
  for (const m of qf) {
    const cands = feederMatchIds(m).map(id => draft.r16Winners[id]);
    if (draft.qfWinners[m.id] && !cands.includes(draft.qfWinners[m.id])) delete draft.qfWinners[m.id];
  }
  for (const m of sf) {
    const cands = feederMatchIds(m).map(id => draft.qfWinners[id]);
    if (draft.sfWinners[m.id] && !cands.includes(draft.sfWinners[m.id])) delete draft.sfWinners[m.id];
  }
  if (fin && draft.champion) {
    const cands = feederMatchIds(fin).map(id => draft.sfWinners[id]);
    if (!cands.includes(draft.champion)) draft.champion = null;
  }
  renderBracketContent();
};

window.resetBracketDraft = function() {
  if (adminBracketTargetUid) adminBracketDraft = draftFromSaved(activeSavedBracket());
  else bracketDraft = draftFromSaved(myBracketSaved);
  renderBracketContent();
};

// Admin: open the bracket builder acting as another player. Picks/saves target
// that player's bracketPicks doc (rules already allow admin writes).
window.adminEditBracket = async function() {
  if (!isAdmin) return;
  const uid = document.getElementById("admin-bracket-player")?.value;
  if (!uid) { toast("Select a player", "error"); return; }
  try { await fetchAllPlayerPreds(); } catch(e) { /* fall through with whatever cache exists */ }
  adminBracketTargetUid = uid;
  adminBracketDraft = null;
  bracketView = 'my';
  showPage('bracket');
};
window.exitAdminBracket = function() {
  adminBracketTargetUid = null;
  adminBracketDraft = null;
  renderBracketContent();
};

window.saveBracket = async function() {
  if (!canEditBracket()) { toast("The bracket is locked — picks can no longer be changed", "error"); return; }
  const draft = getBracketDraft();
  // Partial brackets are allowed — only block genuinely inconsistent picks.
  const { ok, errors } = validateBracketPick(draft, resolvedR16TeamMap(), MATCHES, { partial: true });
  if (!ok) { toast(errors[0], "error", 5000); return; }
  bracketSaving = true;
  renderBracketContent();
  try {
    const targetUid = activeBracketUid();
    await setDoc(doc(db, "bracketPicks", targetUid), {
      tournamentId: "wc2026",
      version: 1,
      savedAt: serverTimestamp(),
      r16Winners: draft.r16Winners,
      qfWinners: draft.qfWinners,
      sfWinners: draft.sfWinners,
      champion: draft.champion || "",
      ...(adminBracketTargetUid ? { setByAdmin: currentUser.uid } : {}),
    });
    const savedObj = { ...draftFromSaved(draft), tournamentId: "wc2026", version: 1 };
    if (adminBracketTargetUid) {
      if (predsCache) predsCache.bracketPicks[targetUid] = savedObj;
      toast(`Saved ${activeBracketName()}'s bracket`, "success");
    } else {
      myBracketSaved = savedObj;
      if (predsCache) predsCache.bracketPicks[currentUser.uid] = savedObj;
      toast("Bracket saved!", "success");
    }
  } catch(e) {
    if (e.code === "permission-denied") {
      toast(isBracketLocked()
        ? "The bracket is locked — picks can no longer be changed"
        : "Bracket saving isn't open yet — an admin needs to open the Admin tab once to initialize it", "error", 6000);
    } else {
      toast("Save failed: " + e.message, "error");
    }
  } finally {
    bracketSaving = false;
    renderBracketContent();
  }
};

const BRACKET_VIEWS = [
  { key: 'mine',        label: 'My Bracket' },
  { key: 'all',         label: 'All Picks' },
  { key: 'leaderboard', label: 'Leaderboard' },
  { key: 'rules',       label: 'Rules' },
];

window.setBracketView = function(key) {
  bracketView = key;
  renderBracketContent();
};

function renderBracketContent() {
  const el = document.getElementById("bracket-content");
  if (!el || !currentUser) return;
  if (!predsCache) { loadBracket(); return; }

  const locked = isBracketLocked();
  const lockAt = getBracketLockTime(MATCHES);

  const adminBanner = adminBracketTargetUid
    ? `<div class="bracket-admin-banner">🛡️ Admin — editing <strong>${escapeHtml(activeBracketName())}</strong>'s bracket. Your picks save to their bracket.<button class="btn btn-ghost btn-sm" onclick="exitAdminBracket()">Exit to my bracket</button></div>`
    : '';

  const header = adminBanner + `<div class="bracket-head">
    <div class="section-sub" style="margin-bottom:12px">${locked
      ? '🔒 Locked — all brackets are revealed.'
      : `Picks lock 30 mins before the first R16 kickoff · ${lockAt ? formatDate(lockAt.toISOString()) : '—'}`}</div>
  </div>`;

  // Same rail pattern as the Predict tab's phase rail.
  const rail = `<div class="dig-group-rail bracket-rail">${BRACKET_VIEWS.map(v =>
    `<button class="dig-group-rail-btn${v.key === bracketView ? ' active' : ''}" onclick="setBracketView('${v.key}')">${v.label}</button>`
  ).join('')}</div>`;

  let body = '';
  if (bracketView === 'all') body = renderAllBracketPicksSection(locked);
  else if (bracketView === 'leaderboard') body = renderBracketLeaderboardSection(locked);
  else if (bracketView === 'rules') body = renderBracketRulesSection();
  else body = renderMyBracketSection(locked);

  // Re-rendering replaces the whole tree, which would snap the horizontal
  // bracket scroller back to the far left on every pick. Carry the scroll
  // position (and the page's vertical position) across the rebuild so the
  // view stays put and just updates in place.
  const prevTree = el.querySelector('.btree-scroll');
  const treeScrollLeft = prevTree ? prevTree.scrollLeft : 0;
  const pageScrollY = window.scrollY;
  el.innerHTML = header + rail + body;
  const newTree = el.querySelector('.btree-scroll');
  if (newTree) newTree.scrollLeft = treeScrollLeft;
  window.scrollTo(0, pageScrollY);
}

function renderMyBracketSection(locked) {
  const editable = canEditBracket();
  const saved = activeSavedBracket();
  const pick = editable ? getBracketDraft() : draftFromSaved(saved);
  const hasSaved = !!saved;
  const myPts = calcBracketPoints(saved, allResults, MATCHES, bracketTeamsOf);

  let footer = '';
  if (editable) {
    const dirty = bracketDraftDirty();
    // Save is allowed on a partial bracket; only genuine inconsistencies block it.
    const { ok, errors } = validateBracketPick(pick, resolvedR16TeamMap(), MATCHES, { partial: true });
    const complete = validateBracketPick(pick, resolvedR16TeamMap(), MATCHES).ok;
    const status = bracketSaving ? '<span class="hint"><span class="dot"></span>SAVING…</span>'
      : !ok
        ? `<span class="hint">${escapeHtml(errors[0])}</span>`
        : dirty
          ? '<span class="hint">Unsaved changes — you can save a partial bracket and finish later.</span>'
          : (hasSaved ? `<span class="dig-saved-pill"><span class="check">✓</span>BRACKET SAVED${complete ? '' : ' · PARTIAL'}</span>` : '');
    footer = `<div class="bracket-actions">
      ${status}
      ${dirty ? `<button class="btn btn-ghost btn-sm" onclick="resetBracketDraft()">Discard changes</button>` : ''}
    </div>
    <button class="btn btn-primary bracket-save-btn" onclick="saveBracket()" ${(!ok || bracketSaving || !dirty) ? 'disabled' : ''}>SAVE BRACKET</button>`;
    if (locked && isAdmin) {
      footer = `<p class="text-muted text-sm" style="margin-top:10px">🛡️ Admin: the bracket is locked for players, but you can still edit and save your own.</p>` + footer;
    }
  } else if (!hasSaved) {
    footer = '<div class="empty-state" style="padding:18px 0"><div class="empty-title">No bracket submitted before lock</div></div>';
  }

  const ptsLine = hasSaved
    ? `<span class="bracket-my-pts">${adminBracketTargetUid ? escapeHtml(activeBracketName()) + "'s" : "Your"} bracket points: <strong>${myPts}</strong> / ${BRACKET_MAX_POINTS.toLocaleString('en-US')}</span>` : '';

  return `<section class="bracket-section">
    ${ptsLine}
    ${(!locked) ? '<p class="text-muted text-sm" style="margin:6px 0 4px">Pick a winner for every match — later rounds unlock from your earlier picks.</p>' : ''}
    ${renderMyBracketRounds(pick, editable)}
    ${footer}
  </section>`;
}

function renderBracketLeaderboardSection(locked) {
  const picks = predsCache.bracketPicks || {};
  if (!locked) {
    const myPts = calcBracketPoints(myBracketSaved, allResults, MATCHES, bracketTeamsOf);
    return `<section class="bracket-section">
      <div class="bracket-section-head"><span class="bracket-section-title">Bracket Leaderboard</span><span class="bracket-locked-chip">🔒 AFTER LOCK</span></div>
      <p class="text-muted text-sm">The leaderboard opens once the bracket locks. ${myBracketSaved ? `Your bracket points so far: <strong>${myPts}</strong>.` : ''}</p>
    </section>`;
  }
  const rows = predsCache.players.map(p => ({
    p,
    pts: calcBracketPoints(picks[p.uid], allResults, MATCHES, bracketTeamsOf),
    champion: picks[p.uid]?.champion || null,
    hasPick: !!picks[p.uid],
  })).sort((a,b) => b.pts - a.pts);
  let prevRank = 0, prevPts = null;
  const body = rows.map((row, i) => {
    const rank = row.pts === prevPts ? prevRank : i + 1;
    prevRank = rank; prevPts = row.pts;
    const champ = row.champion ? `${FLAGS[row.champion] ? FLAGS[row.champion] + ' ' : ''}${escapeHtml(row.champion)}` : '<span class="picks-no-pred">—</span>';
    return `<tr${row.p.uid === currentUser.uid ? ' class="picks-me"' : ''}>
      <td class="rank-num">${rank===1?"🥇":rank===2?"🥈":rank===3?"🥉":rank}</td>
      <td class="player-row-name" onclick="showPlayerBracket('${row.p.uid}')">${escapeHtml(row.p.name)}${row.p.uid===currentUser.uid?' <span class="chip" style="font-size:10px;vertical-align:middle">you</span>':''}${row.hasPick?'':' <span class="chip" title="No bracket submitted before lock">no bracket</span>'}</td>
      <td>${champ}</td>
      <td class="pts-col pts-total" style="text-align:right">${row.pts}</td>
    </tr>`;
  }).join('');
  return `<section class="bracket-section">
    <div class="bracket-section-head"><span class="bracket-section-title">Bracket Leaderboard</span><span class="text-muted text-sm">Max ${BRACKET_MAX_POINTS.toLocaleString('en-US')}</span></div>
    <p class="text-muted text-sm" style="margin-bottom:8px">Bracket points only — tap a player to view their full bracket.</p>
    <div class="picks-table-wrap"><table class="standings-table">
      <thead><tr><th>#</th><th>Player</th><th>Champion Pick</th><th style="text-align:right">Bracket Pts</th></tr></thead>
      <tbody>${body}</tbody>
    </table></div>
  </section>`;
}

const ALLPICKS_ROUNDS = [
  { key: 'all', label: 'All' },
  { key: 'R16', label: 'R16' },
  { key: 'QF',  label: 'QF' },
  { key: 'SF',  label: 'SF' },
  { key: 'FIN', label: 'Final' },
];

// Two-letter initials for a player avatar (first letters of first+last word).
function playerInitials(name){ return (name||"?").trim().split(/\s+/).map(w=>w[0]).join("").slice(0,2).toUpperCase(); }

// One row's worth of consensus data for a knockout match — who picked which
// team to advance, sorted by popularity. Returns null if nobody has picked it
// yet, or if it's filtered out by the current round filter.
function buildAllPicksRow(m, label) {
  const picks = predsCache.bracketPicks || {};
  const players = predsCache.players;
  const roundKey = label === 'FINAL' ? 'FIN' : label;
  if (allPicksRound !== 'all' && allPicksRound !== roundKey) return null;

  const counts = {};
  players.forEach(p => {
    const w = pickedWinnerFor(picks[p.uid], m);
    if (w) (counts[w] = counts[w] || []).push(p);
  });
  if (!Object.keys(counts).length) return null;

  const { t1, t2 } = resolveMatchTeamNames(m, allResults[m.id]);
  const matchup = `${t1} vs ${t2}`;
  const teamsSorted = Object.entries(counts).sort((a, b) => b[1].length - a[1].length);
  const total = teamsSorted.reduce((s, [, ps]) => s + ps.length, 0) || 1;
  const [leadTeam, leadPs] = teamsSorted[0];
  const leadPct = Math.round(leadPs.length / total * 100);
  const actual = getActualWinner(m.id, allResults, MATCHES, bracketTeamsOf);
  const expanded = !!allPicksExpanded[m.id];

  const groupsHtml = teamsSorted.map(([team, ps], idx) => {
    const pct = Math.round(ps.length / total * 100);
    const state = actual ? (team === actual ? ' is-correct' : ' is-wrong') : (idx === 0 ? ' is-lead' : '');
    const dots = Array.from({ length: total }, (_, i) => `<span class="ap-dot${i < ps.length ? ' on' : ''}"></span>`).join('');
    const cards = ps.map(p => `
      <button class="ap-pcard" onclick="showPlayerBracket('${p.uid}')">
        <span class="ap-avatar">${escapeHtml(playerInitials(p.name))}</span>
        <span class="ap-pname">${escapeHtml(p.name)}</span>
      </button>`).join('');
    return `<div class="ap-team${state}">
      <div class="ap-team-top">
        <span class="ap-team-flag">${FLAGS[team] || '🏳️'}</span>
        <div class="ap-team-id">
          <span class="ap-team-name">${escapeHtml(team)}</span>
          <span class="ap-team-pct">${pct}%</span>
          <span class="ap-team-count">${ps.length} of ${total} player${total === 1 ? '' : 's'}</span>
        </div>
        <div class="ap-meter"><div class="ap-dots">${dots}</div><span class="ap-frac">${ps.length}/${total}</span></div>
      </div>
      <div class="ap-sub">Players who picked ${escapeHtml(team)}</div>
      <div class="ap-cards">${cards}</div>
    </div>`;
  }).join('');

  return `<div class="allpicks-row${expanded ? ' is-expanded' : ''}">
    <button class="allpicks-row-head" onclick="toggleAllPicksRow('${m.id}')">
      <span class="allpicks-row-label">${label} · ${escapeHtml(matchup)}${actual ? ` · winner: <strong>${escapeHtml(actual)}</strong>` : ''}</span>
      <span class="allpicks-row-toggle">
        <span class="allpicks-row-bar"><span class="allpicks-row-fill" style="width:${leadPct}%"></span></span>
        <span class="allpicks-row-lead">${FLAGS[leadTeam] ? FLAGS[leadTeam] + ' ' : ''}${escapeHtml(leadTeam)} ${leadPct}%</span>
        <span class="allpicks-row-chevron">⌄</span>
      </span>
    </button>
    <div class="allpicks-row-body">${groupsHtml}</div>
  </div>`;
}

function buildAllPicksRowsHtml() {
  const { r16, qf, sf, fin } = getBracketRounds(MATCHES);
  const rows = [
    ...r16.map(m => buildAllPicksRow(m, 'R16')),
    ...qf.map(m => buildAllPicksRow(m, 'QF')),
    ...sf.map(m => buildAllPicksRow(m, 'SF')),
    ...(fin ? [buildAllPicksRow(fin, 'FINAL')] : []),
  ].filter(Boolean);
  return rows.join('') || `<p class="text-muted text-sm" style="padding:8px 0">${allPicksRound !== 'all' ? 'No matches in this round yet.' : 'No bracket picks submitted.'}</p>`;
}

// Round chips update only the rows/rail in place — never the whole section.
window.setAllPicksRound = function(key) {
  allPicksRound = key;
  const railEl = document.getElementById('allpicks-round-rail');
  if (railEl) railEl.querySelectorAll('.dig-group-rail-btn').forEach(b => b.classList.toggle('active', b.dataset.round === key));
  const rowsEl = document.getElementById('allpicks-rows');
  if (rowsEl) rowsEl.innerHTML = buildAllPicksRowsHtml();
};
window.toggleAllPicksRow = function(matchId) {
  allPicksExpanded[matchId] = !allPicksExpanded[matchId];
  const rowsEl = document.getElementById('allpicks-rows');
  if (rowsEl) rowsEl.innerHTML = buildAllPicksRowsHtml();
};

function renderAllBracketPicksSection(locked) {
  if (!locked) {
    return `<section class="bracket-section">
      <div class="bracket-section-head"><span class="bracket-section-title">All Picks</span><span class="bracket-locked-chip">🔒 AFTER LOCK</span></div>
      <p class="text-muted text-sm">All brackets reveal after lock — nobody can see your picks until then.</p>
    </section>`;
  }

  return `<section class="bracket-section">
    <div class="bracket-section-head"><span class="bracket-section-title">All Picks</span><span class="bracket-revealed-chip">● REVEALED</span></div>
    <div class="dig-group-rail allpicks-round-rail" id="allpicks-round-rail">${ALLPICKS_ROUNDS.map(r => `<button class="dig-group-rail-btn${r.key === allPicksRound ? ' active' : ''}" data-round="${r.key}" onclick="setAllPicksRound('${r.key}')">${r.label}</button>`).join('')}</div>
    <div id="allpicks-rows">${buildAllPicksRowsHtml()}</div>
  </section>`;
}

function renderBracketRulesSection() {
  return `<section class="bracket-section">
    <div class="bracket-section-head"><span class="bracket-section-title">Rules</span></div>
    <div class="bd-row hit"><span class="bd-mark">✓</span><span class="bd-label">Correct R16 winner (QF team)</span><span class="bd-pts">+${BRACKET_ROUND_POINTS.R16} each</span></div>
    <div class="bd-row hit"><span class="bd-mark">✓</span><span class="bd-label">Correct QF winner (SF team)</span><span class="bd-pts">+${BRACKET_ROUND_POINTS.QF} each</span></div>
    <div class="bd-row hit"><span class="bd-mark">✓</span><span class="bd-label">Correct SF winner (finalist)</span><span class="bd-pts">+${BRACKET_ROUND_POINTS.SF} each</span></div>
    <div class="bd-row hit"><span class="bd-mark">✓</span><span class="bd-label">Correct champion</span><span class="bd-pts">+${BRACKET_ROUND_POINTS.FIN}</span></div>
    <div class="bd-total"><span>Maximum</span><span>${BRACKET_MAX_POINTS} pts</span></div>
    <p class="text-muted text-sm" style="margin-top:10px">
      The 3rd-place game is not part of the bracket. Bracket points count
      toward your MOOZ FIFA total on the Table tab, and are also ranked
      separately in the Bracket Leaderboard.<br><br>
      The bracket locks 30 minutes before the first Round of 16 kickoff${getBracketLockTime(MATCHES) ? ` (${formatDate(getBracketLockTime(MATCHES).toISOString())})` : ''}.
      All brackets reveal after lock.
    </p>
  </section>`;
}

// Full-bracket viewer for any player (leaderboard / All Picks tap-through).
window.showPlayerBracket = function(uid) {
  if (!predsCache) return;
  if (!isBracketLocked() && uid !== currentUser.uid && !isAdmin) {
    toast("Brackets reveal after lock", "info");
    return;
  }
  const player = predsCache.players.find(p => p.uid === uid);
  const pick = predsCache.bracketPicks?.[uid];
  if (!player) return;
  const pts = calcBracketPoints(pick, allResults, MATCHES, bracketTeamsOf);
  const rows = pick ? calcBracketBreakdown(pick, allResults, MATCHES, bracketTeamsOf) : [];
  document.getElementById("bracket-view-title").textContent = `${player.name.toUpperCase()} — BRACKET`;
  document.getElementById("bracket-view-body").innerHTML = !pick
    ? '<div class="empty-state"><div class="empty-icon">📭</div><div class="empty-title">No bracket submitted</div></div>'
    : `${rows.map(r => `
        <div class="bd-row${r.hit ? ' hit' : ''}">
          <span class="bd-mark">${r.actual ? (r.hit ? '✓' : '✗') : '·'}</span>
          <span class="bd-label">${r.round === 'FIN' ? 'CHAMPION' : r.round}: <strong>${escapeHtml(r.pick || '—')}</strong>${r.actual && !r.hit ? ` <span class="text-muted">(winner: ${escapeHtml(r.actual)})</span>` : ''}</span>
          <span class="bd-pts">${r.hit ? '+' + r.pts : '0'}</span>
        </div>`).join('')}
      <div class="bd-total"><span>Bracket total</span><span>+${pts} pts</span></div>`;
  document.getElementById("bracket-view-overlay").classList.add("open");
};

window.closePlayerBracket = function() {
  document.getElementById("bracket-view-overlay").classList.remove("open");
};

// ── PICKS ──
let showPicksPast = false;          // earlier finished matches hidden by default

window.togglePicksPast = function() {
  showPicksPast = !showPicksPast;
  if (predsCache) renderPicksContent();
};

function renderPicksIfVisible() {
  if (predsCache && document.getElementById("page-picks").classList.contains("active")) {
    renderPicksContent();
  }
}

async function loadPicks(force = false) {
  const el = document.getElementById("picks-content");
  if (!predsCache || force) el.innerHTML = '<div class="loading"><div class="spinner"></div><div class="loading-text">Loading picks…</div></div>';
  try {
    await fetchAllPlayerPreds(force);
  } catch(e) {
    el.innerHTML = `<div class="empty-state"><div class="empty-icon">⚠️</div><div class="empty-title">Couldn't load picks</div><div class="text-muted text-sm">${e.message}</div></div>`;
    return;
  }
  renderPicksContent();
}

function renderPicksContent() {
  const el = document.getElementById("picks-content");
  const players = [...predsCache.players].sort((a,b)=>{
    if (a.uid===currentUser.uid) return -1;
    if (b.uid===currentUser.uid) return 1;
    return a.name.localeCompare(b.name);
  });
  const allPlayerPreds = predsCache.preds;
  const matches = [...MATCHES].sort((a,b) => new Date(a.date) - new Date(b.date));
  if (!players.length) { el.innerHTML='<div class="empty-state"><div class="empty-icon">👥</div><div class="empty-title">No players yet</div></div>'; return; }
  // All finished matches except the most recent are hidden behind a
  // "Show earlier matches" toggle; the latest finished and anything
  // ongoing/upcoming stay visible.
  const finished = matches.filter(m => {
    const r = allResults[m.id];
    return r && r.s1 !== undefined && r.s1 !== "";
  });
  const latestFinishedId = finished.length ? finished[finished.length-1].id : null;
  const earlier = new Set(finished.filter(m => m.id !== latestFinishedId).map(m => m.id));
  const visible = showPicksPast ? matches : matches.filter(m => !earlier.has(m.id));
  let headerHtml = "";
  if (earlier.size) {
    headerHtml = `<button class="dig-show-past" onclick="togglePicksPast()">${showPicksPast?'▲ Hide':'▼ Show'} ${earlier.size} earlier match${earlier.size>1?'es':''}</button>`;
  }
  el.innerHTML = headerHtml + visible.map(m=>{
    const locked = isLocked(m);
    const result = allResults[m.id];
    const hasResult = result && result.s1 !== undefined && result.s1 !== "";
    const { t1, t2 } = resolveMatchTeamNames(m, result);
    let statusHtml = "";
    if (hasResult) statusHtml = '<span class="match-status status-result">✓ Result in</span>';
    else if (locked) statusHtml = '<span class="match-status status-locked">🔒 Locked</span>';
    else statusHtml = '<span class="match-status status-open">● Open</span>';
    let bodyHtml = "";
    if (!locked) {
      bodyHtml = `<div class="picks-hidden-note">🔒 Picks hidden until this match locks · ${formatDate(m.date)}</div>`;
    } else {
      const showPoints = hasResult;
      const rows = players.map(p=>{
        const pred = allPlayerPreds[p.uid]?.[m.id];
        const isMe = p.uid===currentUser.uid;
        let pickCell = '<span class="picks-no-pred">—</span>';
        let ptsCell = showPoints ? '<td class="picks-pts-col"><span class="picks-no-pred">—</span></td>' : "";
        if (pred?.s1 !== undefined) {
          const effAdv = isKoScored(m.group) ? resolveAdvancingPick(pred, t1, t2).team : null;
          const advTxt = effAdv ? ` <span class="picks-adv">· ${escapeHtml(effAdv)} thru</span>` : '';
          const penTxt = (pred.pen1 != null && pred.pen2 != null) ? ` <span class="picks-pen">(${pred.pen1}–${pred.pen2} pens)</span>` : '';
          pickCell = `<span class="picks-score">${pred.s1} – ${pred.s2}</span>${penTxt}${advTxt}`;
          // Knockout pick saved as a draw but missing its penalty-shootout
          // score — let the super admin fill in just the pens after lock.
          if (isSuperAdmin() && beforeKickoff(m) && isKoScored(m.group) && pred.s1 === pred.s2 && (pred.pen1 == null || pred.pen2 == null)) {
            pickCell += `<div class="picks-admin-add">
              <span class="picks-pen-label">PENS</span>
              <input type="number" min="0" max="5" id="pa_${m.id}_${p.uid}_p1" class="picks-admin-input" placeholder="–" aria-label="${escapeHtml(p.name)} ${t1} penalty score">
              <span>–</span>
              <input type="number" min="0" max="5" id="pa_${m.id}_${p.uid}_p2" class="picks-admin-input" placeholder="–" aria-label="${escapeHtml(p.name)} ${t2} penalty score">
              <button class="btn btn-ghost btn-xs" onclick="adminSavePenInline('${p.uid}','${m.id}','${m.group}')" title="Save penalty pick for ${escapeHtml(p.name)}">Save</button>
            </div>`;
          }
          if (showPoints) {
            const pts = calcTotalPoints(pred,result,m);
            ptsCell = `<td class="picks-pts-col"><button class="picks-pts picks-pts-btn" onclick="showBreakdown('${m.id}','${p.uid}')">+${pts} ›</button></td>`;
          }
        } else if (isSuperAdmin() && beforeKickoff(m)) {
          // Locked match, no pick — let the super admin fill in a missing
          // pick (score + optional penalty shootout for knockout matches).
          const penInputs = isKoScored(m.group) ? `
            <span class="picks-pen-label">PENS</span>
            <input type="number" min="0" max="5" id="pa_${m.id}_${p.uid}_p1" class="picks-admin-input" placeholder="–" aria-label="${escapeHtml(p.name)} ${t1} penalty score">
            <span>–</span>
            <input type="number" min="0" max="5" id="pa_${m.id}_${p.uid}_p2" class="picks-admin-input" placeholder="–" aria-label="${escapeHtml(p.name)} ${t2} penalty score">` : '';
          pickCell = `<div class="picks-admin-add">
            <input type="number" min="0" max="20" id="pa_${m.id}_${p.uid}_1" class="picks-admin-input" placeholder="–" aria-label="${escapeHtml(p.name)} ${t1} score">
            <span>–</span>
            <input type="number" min="0" max="20" id="pa_${m.id}_${p.uid}_2" class="picks-admin-input" placeholder="–" aria-label="${escapeHtml(p.name)} ${t2} score">
            ${penInputs}
            <button class="btn btn-ghost btn-xs" onclick="adminSavePickInline('${p.uid}','${m.id}','${m.group}')" title="Save pick for ${escapeHtml(p.name)}">Save</button>
          </div>`;
        }
        return `<tr${isMe?' class="picks-me"':""}>
          <td>${isMe?`<strong>${escapeHtml(p.name)}</strong> <span class="chip" style="font-size:10px;padding:1px 7px;vertical-align:middle">you</span>`:escapeHtml(p.name)}</td>
          <td>${pickCell}</td>
          ${showPoints?ptsCell:""}
        </tr>`;
      }).join("");
      bodyHtml = `<div class="picks-table-wrap"><table class="picks-table">
        <thead><tr><th>Player</th><th>Pick</th>${showPoints?'<th style="text-align:right">Pts</th>':""}</tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
    }
    const pensTxt = (hasResult && result.pen1 != null) ? ` <span class="text-muted text-sm">(${result.pen1}–${result.pen2} pens)</span>` : '';
    if (hasResult && m.id !== latestFinishedId) {
      // Earlier finished match — picks collapsed by default.
      bodyHtml = `<button class="btn btn-ghost btn-xs picks-collapse-btn" onclick="togglePicksBody('${m.id}', this)">Show picks ▾</button>
        <div id="picks-body-${m.id}" style="display:none">${bodyHtml}</div>`;
    } else if (hasResult && isAdmin) {
      // Latest finished match — expanded, but admins can collapse it too.
      bodyHtml = `<button class="btn btn-ghost btn-xs picks-collapse-btn" onclick="togglePicksBody('${m.id}', this)">Hide picks ▴</button>
        <div id="picks-body-${m.id}">${bodyHtml}</div>`;
    }
    return `<div class="match-card${hasResult?" has-result":""}">
      <div class="match-meta">
        <span class="match-group">Group ${m.group}</span>
        <span class="match-date">${formatDate(m.date)}</span>
        ${statusHtml}
      </div>
      <div class="match-teams">
        <div class="team-name">${teamFlag(t1)}</div>
        <div class="vs-block">
          ${hasResult?`<span class="score-display">${result.s1}</span><span class="score-sep">–</span><span class="score-display">${result.s2}</span>`:'<span style="color:var(--text3);font-size:13px;padding:0 8px">vs</span>'}
        </div>
        <div class="team-name right">${teamFlag(t2,true)}</div>
      </div>
      ${pensTxt}
      ${bodyHtml}
    </div>`;
  }).join("");
}

window.togglePicksBody = function(matchId, btn) {
  const body = document.getElementById(`picks-body-${matchId}`);
  const open = body.style.display !== "none";
  body.style.display = open ? "none" : "";
  btn.textContent = open ? "Show picks ▾" : "Hide picks ▴";
};

// ── PAYMENT STATUS ──
function paymentIcon(p) {
  return p.paymentStatus === 'paid' ? '💵' : '🍪';
}

window.togglePaymentStatus = async function(uid, name, currentStatus) {
  const newStatus = currentStatus === 'paid' ? 'unpaid' : 'paid';
  try {
    await setDoc(doc(db, "players", uid), { paymentStatus: newStatus }, { merge: true });
    allPlayers[uid] = { ...allPlayers[uid], paymentStatus: newStatus };
    if (predsCache) {
      const p = predsCache.players.find(p=>p.uid===uid);
      if (p) p.paymentStatus = newStatus;
    }
    toast(`${escapeHtml(name)} marked as ${newStatus}`, newStatus === 'paid' ? 'success' : 'info');
    renderAdminPlayers();
  } catch(e) { toast("Error: " + e.message, "error"); }
};

// ── ADMIN ──
async function loadAdminPanel() {
  if (!isAdmin) return;
  const playersSnap = await getDocs(collection(db,"players"));
  allPlayers={};
  playersSnap.forEach(d=>{ allPlayers[d.id]=d.data(); });
  const playerSel = document.getElementById("admin-override-player");
  playerSel.innerHTML = `<option value="">Select player…</option>` +
    Object.entries(allPlayers).map(([uid,p])=>`<option value="${uid}">${escapeHtml(p.name)} (${escapeHtml(p.email)})</option>`).join("");
  const bracketSel = document.getElementById("admin-bracket-player");
  if (bracketSel) bracketSel.innerHTML = playerSel.innerHTML;
  const matchSel = document.getElementById("admin-override-match");
  matchSel.innerHTML = `<option value="">Select match…</option>` +
    MATCHES.map(m=>{
      const { t1, t2 } = resolveMatchTeamNames(m, allResults[m.id]);
      return `<option value="${m.id}">Grp ${m.group}: ${escapeHtml(t1)} vs ${escapeHtml(t2)} — ${formatDate(m.date)}</option>`;
    }).join("");
  renderAdminResults();
  renderAdminPlayers();
  renderAdminOverrides();
  populateAdminAdvMatchSelect();
  ensureBracketConfig();
}

// ── BRACKET CONFIG (admin) ──
// Firestore rules can't read matches.json, so the bracket lock lives in
// meta/bracketConfig: { enabled, lockAt, lockMatchId, revealAfterLock }.
// Rules FAIL CLOSED — bracket writes are rejected until this doc exists —
// so keep it synced with the schedule whenever an admin opens the panel.
async function ensureBracketConfig() {
  const statusEl = document.getElementById("admin-bracket-config-status");
  const lockMatch = getBracketLockMatch(MATCHES);
  if (!lockMatch) {
    if (statusEl) statusEl.textContent = "No R16 matches in the schedule — bracket lock can't be derived.";
    return;
  }
  const lockMs = getBracketLockTime(MATCHES).getTime();
  const upToDate = bracketConfig &&
    bracketConfig.lockAt?.toMillis?.() === lockMs &&
    bracketConfig.lockMatchId === lockMatch.id;
  try {
    if (!upToDate) {
      await setDoc(doc(db, "meta", "bracketConfig"), {
        enabled: bracketConfig?.enabled ?? true,
        lockAt: Timestamp.fromMillis(lockMs),
        lockMatchId: lockMatch.id,
        revealAfterLock: bracketConfig?.revealAfterLock ?? true,
        updatedAt: serverTimestamp(),
        updatedBy: currentUser.uid,
      }, { merge: true });
    }
    if (statusEl) statusEl.innerHTML = `✅ Bracket config OK — locks 30 mins before the first R16 kickoff (<strong>${lockMatch.id}</strong>): ${formatDate(new Date(lockMs).toISOString())}.`;
  } catch(e) {
    if (statusEl) statusEl.textContent = "⚠️ Couldn't write meta/bracketConfig: " + e.message;
    console.error("[bracket] ensureBracketConfig failed", e);
  }
}

let showAdminPast = false;
window.toggleAdminPast = function() {
  showAdminPast = !showAdminPast;
  renderAdminResults();
};

function renderAdminResults() {
  const el = document.getElementById("admin-results-list");
  const sorted = [...MATCHES].sort((a,b)=>new Date(a.date)-new Date(b.date));
  // Same "earlier match" threshold as the Predict tab: collapse once a
  // result exists AND it's been 3h+ since kickoff — never hide a match
  // that's still awaiting a result, since the admin needs to see it.
  const earlier = sorted.filter(m => (allResults[m.id]||{}).s1 !== undefined && isFinishedTime(m));
  const visible = showAdminPast ? sorted : sorted.filter(m => !earlier.includes(m));
  let html = '';
  if (earlier.length) {
    html += `<button class="dig-show-past" onclick="toggleAdminPast()">${showAdminPast?'▲ Hide':'▼ Show'} ${earlier.length} earlier match${earlier.length>1?'es':''}</button>`;
  }
  html += visible.map(m=>{
    const res = allResults[m.id]||{};
    const hasRes = res.s1 !== undefined;
    const isKO = KO_GROUPS.includes(m.group);
    const hasPens = res.pen1 != null && res.pen2 != null;
    const { t1, t2 } = resolveMatchTeamNames(m, res);
    const inputStyle = 'width:54px;text-align:center;font-family:var(--font-m);font-size:15px;font-weight:500;padding:8px 6px;background:var(--surface2);border:1px solid var(--border2);border-radius:8px;color:var(--text);outline:none';
    return `<div class="admin-match-card">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span class="match-group">Grp ${m.group}</span>
        <strong>${escapeHtml(t1)} vs ${escapeHtml(t2)}</strong>
        <span class="text-muted text-sm">${formatDate(m.date)}</span>
        ${hasRes?`<span class="chip green">Result: ${res.s1}–${res.s2}${hasPens?` (${res.pen1}–${res.pen2} pens)`:''}</span>`:'<span class="chip red">No result</span>'}
      </div>
      <div class="admin-result-row">
        <span style="font-size:12px;color:var(--text2)">${escapeHtml(t1)}:</span>
        <input type="number" min="0" max="20" value="${res.s1??""}" id="ar1_${m.id}" placeholder="S1" style="${inputStyle}">
        <span style="color:var(--text3)">–</span>
        <input type="number" min="0" max="20" value="${res.s2??""}" id="ar2_${m.id}" placeholder="S2" style="${inputStyle}">
        <span style="font-size:12px;color:var(--text2)">${escapeHtml(t2)}</span>
        <button class="btn btn-primary btn-sm" onclick="saveResult('${m.id}')">Save Result</button>
        ${hasRes?`<button class="btn btn-danger btn-sm" onclick="clearResult('${m.id}')">Clear</button>`:""}
      </div>
      ${isKO?`<div class="admin-result-row admin-pens-row">
        <span style="font-size:12px;color:var(--text2)">Penalties (only if drawn):</span>
        <input type="number" min="0" max="20" value="${res.pen1??""}" id="ap1_${m.id}" placeholder="P1" style="${inputStyle}">
        <span style="color:var(--text3)">–</span>
        <input type="number" min="0" max="20" value="${res.pen2??""}" id="ap2_${m.id}" placeholder="P2" style="${inputStyle}">
        <span class="text-muted text-sm">Needed so the bracket can resolve the winner of a drawn knockout match.</span>
      </div>`:''}
    </div>`;
  }).join("");
  el.innerHTML = html;
}

function renderAdminPlayers() {
  const el = document.getElementById("admin-players-list");
  const list = Object.entries(allPlayers);
  if (!list.length) { el.innerHTML='<div class="empty-state"><div>No players registered yet</div></div>'; return; }
  const superAdmin = isSuperAdmin();
  el.innerHTML = `<div class="card card-body" style="padding:0"><table class="standings-table" style="width:100%">
    <thead><tr><th>Name</th><th>Email</th><th>Payment</th>${superAdmin?'<th>Role</th>':''}<th>Actions</th></tr></thead>
    <tbody>${list.map(([uid,p])=>{
      const isPaid = p.paymentStatus === 'paid';
      const icon = isPaid ? '💵' : '🍪';
      const statusLabel = isPaid ? 'Paid' : 'Unpaid';
      const isPlayerAdmin = p.role === 'admin';
      const roleCell = !superAdmin ? '' :
        p.email === SUPER_ADMIN_EMAIL
          ? '<td><span class="badge">SUPER ADMIN</span></td>'
          : `<td><button class="btn btn-ghost btn-xs" title="Click to toggle admin role" onclick="toggleAdminRole('${uid}',${escapeHtml(JSON.stringify(p.name))},${isPlayerAdmin})">
              ${isPlayerAdmin ? '🛡️ Admin' : '👤 Player'}
            </button></td>`;
      const isHidden = !!p.hidden;
      const isFrozen = !!p.frozen;
      return `<tr${isHidden?' style="opacity:.55"':''}>
        <td class="bold">${escapeHtml(p.name)}${isPlayerAdmin?' <span class="badge">ADMIN</span>':''}${isHidden?' <span class="badge">HIDDEN</span>':''}${isFrozen?' <span class="badge">FROZEN</span>':''}</td>
        <td class="text-muted">${escapeHtml(p.email)}</td>
        <td>
          <button class="btn btn-ghost btn-xs" title="Click to toggle" onclick="togglePaymentStatus('${uid}',${escapeHtml(JSON.stringify(p.name))},'${p.paymentStatus||'unpaid'}')">
            ${icon} ${statusLabel}
          </button>
        </td>
        ${roleCell}
        <td style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-ghost btn-xs" title="Click to toggle visibility in standings/picks" onclick="togglePlayerVisibility('${uid}',${escapeHtml(JSON.stringify(p.name))},${isHidden})">
            ${isHidden ? '🚫 Hidden' : '👁️ Visible'}
          </button>
          <button class="btn btn-ghost btn-xs" title="Freeze stops their score updating on the scoreboard; they can still submit picks" onclick="togglePlayerFreeze('${uid}',${escapeHtml(JSON.stringify(p.name))},${isFrozen})">
            ${isFrozen ? '🔥 Unfreeze' : '❄️ Freeze'}
          </button>
          <button class="btn btn-danger btn-xs" onclick="removePlayer('${uid}',${escapeHtml(JSON.stringify(p.name))})">Remove</button>
        </td>
      </tr>`;
    }).join("")}
    </tbody></table></div>`;
}

window.runManualSync = async function() {
  const btn = document.getElementById('manual-sync-btn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Syncing…'; }
  try {
    const res = await httpsCallable(fns, 'triggerSync')();
    const d = res.data || {};
    if (d.error) {
      toast(`Sync error: ${d.error}`, 'error', 6000);
    } else if (d.message) {
      toast(d.message, 'error', 6000);
    } else if (d.synced > 0) {
      toast(`Synced ${d.synced} result${d.synced>1?'s':''} from the live API`, 'success');
    } else {
      const { fixturesFetched: fetched, fixturesMatched: matched, fixturesFinished: finished, skippedManual, skippedNoScore } = d;
      let msg = `No new results. API returned ${fetched ?? '?'} fixtures, ${matched ?? '?'} matched our teams, ${finished ?? '?'} of those finished.`;
      if (skippedManual) msg += ` ${skippedManual} already manually entered.`;
      if (skippedNoScore) msg += ` ${skippedNoScore} finished but missing a score from the API.`;
      toast(msg, 'info', 8000);
    }
  } catch(e) {
    toast("Sync failed: " + (e.message || e), "error", 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 Sync scores now'; }
  }
};

window.toggleAdminRole = async function(uid, name, currentlyAdmin) {
  const newRole = currentlyAdmin ? 'player' : 'admin';
  const verb = currentlyAdmin ? 'Revoke admin from' : 'Make';
  if (!(await showConfirm(`${verb} "${name}"${currentlyAdmin?'':' an admin'}? Admins can enter results, edit any pick, and manage players.`, currentlyAdmin?'Revoke admin':'Make admin', currentlyAdmin))) return;
  try {
    await httpsCallable(fns, 'setPlayerRole')({ uid, role: newRole });
    allPlayers[uid] = { ...allPlayers[uid], role: newRole };
    toast(`${escapeHtml(name)} is now ${newRole === 'admin' ? 'an admin' : 'a regular player'}`, 'success');
    renderAdminPlayers();
  } catch(e) { toast("Error: " + (e.message || e), "error"); }
};

window.togglePlayerVisibility = async function(uid, name, currentlyHidden) {
  const newHidden = !currentlyHidden;
  try {
    await setDoc(doc(db, "players", uid), { hidden: newHidden }, { merge: true });
    allPlayers[uid] = { ...allPlayers[uid], hidden: newHidden };
    predsCache = null;
    toast(`${escapeHtml(name)} is now ${newHidden ? 'hidden from' : 'visible in'} standings/picks`, 'info');
    renderAdminPlayers();
  } catch(e) { toast("Error: " + e.message, "error"); }
};

window.togglePlayerFreeze = async function(uid, name, currentlyFrozen) {
  try {
    if (currentlyFrozen) {
      await setDoc(doc(db, "players", uid), { frozen: false, frozenScore: deleteField() }, { merge: true });
      allPlayers[uid] = { ...allPlayers[uid], frozen: false, frozenScore: undefined };
      toast(`${escapeHtml(name)}'s score is unfrozen`, 'success');
    } else {
      const cache = await fetchAllPlayerPreds();
      const totals = computeTotals(cache);
      const frozenScore = totals.find(p=>p.uid===uid)?.total || 0;
      await setDoc(doc(db, "players", uid), { frozen: true, frozenScore }, { merge: true });
      allPlayers[uid] = { ...allPlayers[uid], frozen: true, frozenScore };
      toast(`${escapeHtml(name)}'s score is frozen at ${frozenScore} — they can still submit picks`, 'info');
    }
    if (predsCache) {
      const p = predsCache.players.find(p=>p.uid===uid);
      if (p) { p.frozen = allPlayers[uid].frozen; p.frozenScore = allPlayers[uid].frozenScore; }
    }
    renderAdminPlayers();
  } catch(e) { toast("Error: " + e.message, "error"); }
};

async function renderAdminOverrides() {
  const el = document.getElementById("admin-overrides-list");
  const snap = await getDocs(collection(db,"overrides"));
  const list = [];
  snap.forEach(d=>list.push({id:d.id,...d.data()}));
  if (!list.length) { el.innerHTML='<p class="text-muted text-sm" style="padding:8px 0">No active overrides.</p>'; return; }
  el.innerHTML = list.map(o=>{
    const match = MATCHES.find(m=>m.id===o.matchId);
    const player = allPlayers[o.uid];
    let matchLabel = o.matchId;
    if (match) {
      const { t1, t2 } = resolveMatchTeamNames(match, allResults[match.id]);
      matchLabel = `Grp ${match.group}: ${escapeHtml(t1)} vs ${escapeHtml(t2)}`;
    }
    return `<div class="override-card">
      <span>🔓 <strong>${player?.name||o.uid}</strong> — ${matchLabel}</span>
      <button class="btn btn-danger btn-xs" onclick="revokeOverride('${o.id}')">Revoke</button>
    </div>`;
  }).join("");
}

window.saveResult = async function(matchId) {
  const match = MATCHES.find(m=>m.id===matchId);
  const team1 = match?.team1, team2 = match?.team2, group = match?.group;
  const s1 = document.getElementById(`ar1_${matchId}`)?.value;
  const s2 = document.getElementById(`ar2_${matchId}`)?.value;
  if (!validateScore(s1) || !validateScore(s2)) { toast("Scores must be integers from 0 to 20","error"); return; }

  const data = {
    s1: parseInt(s1,10), s2: parseInt(s2,10),
    team1, team2, group,
    final: true,
    updatedAt: serverTimestamp(),
    savedBy: currentUser.uid,
  };

  // This is a full document replace (not a merge) below, so carry forward
  // any admin-set "who advances" override — otherwise re-saving a result
  // (e.g. fixing a score typo) would silently wipe it out.
  const existingOverride = allResults[matchId]?.advancingOverride;
  if (existingOverride) data.advancingOverride = existingOverride;

  // Knockout matches: optional penalty shootout entry
  if (KO_GROUPS.includes(group)) {
    const p1 = document.getElementById(`ap1_${matchId}`)?.value ?? "";
    const p2 = document.getElementById(`ap2_${matchId}`)?.value ?? "";
    const drawn = parseInt(s1,10) === parseInt(s2,10);
    if (p1 !== "" || p2 !== "") {
      if (!validateScore(p1) || !validateScore(p2)) { toast("Penalty scores must be integers from 0 to 20","error"); return; }
      if (parseInt(p1,10) === parseInt(p2,10)) { toast("Penalty shootout can't end level — enter the final shootout score","error"); return; }
      data.pen1 = parseInt(p1,10);
      data.pen2 = parseInt(p2,10);
    } else if (drawn) {
      toast("This knockout match is drawn — enter the penalty shootout score so the bracket can resolve the winner","error",5000);
      return;
    }
  }

  try {
    await setDoc(doc(db,"results",matchId), data);
    toast("Result saved!","success");
    renderAdminResults();
  } catch(e) { toast("Error: "+e.message,"error"); }
};

window.clearResult = async function(matchId) {
  if (!(await showConfirm("Clear this result? Player points for this match will be removed until a new result is entered.", "Clear result"))) return;
  try { await deleteDoc(doc(db,"results",matchId)); toast("Result cleared","info"); renderAdminResults(); }
  catch(e) { toast("Error: "+e.message,"error"); }
};

// Inline "fill in a missing pick" save from the All Picks page (super admin
// only). Knockout matches also accept an optional penalty-shootout score —
// only valid alongside a drawn regulation score, same as a player's own pick.
window.adminSavePickInline = async function(uid, matchId, group) {
  const _m = MATCHES.find(m => m.id === matchId);
  if (_m && !beforeKickoff(_m)) { toast("Match has kicked off — picks can no longer be changed","error"); return; }
  const s1El = document.getElementById(`pa_${matchId}_${uid}_1`);
  const s2El = document.getElementById(`pa_${matchId}_${uid}_2`);
  const s1 = s1El.value, s2 = s2El.value;
  if (!validateScore(s1) || !validateScore(s2)) { toast("Enter both scores (0–20)","error"); return; }
  const data = {
    s1: parseInt(s1,10), s2: parseInt(s2,10), group,
    savedAt: serverTimestamp(), setByAdmin: currentUser.uid,
  };
  if (isKoScored(group)) {
    const p1 = document.getElementById(`pa_${matchId}_${uid}_p1`)?.value ?? "";
    const p2 = document.getElementById(`pa_${matchId}_${uid}_p2`)?.value ?? "";
    if (p1 !== "" || p2 !== "") {
      if (!validatePenScore(p1) || !validatePenScore(p2)) { toast("Enter both penalty scores (0–5)","error"); return; }
      if (data.s1 !== data.s2) { toast("A penalty pick only applies to a drawn score — clear the pens or make the score a draw","error",5000); return; }
      data.pen1 = parseInt(p1,10);
      data.pen2 = parseInt(p2,10);
    }
  }
  try {
    await setDoc(doc(db, `predictions_${uid}`, matchId), data, { merge: true });
    toast("Pick saved","success");
    await fetchAllPlayerPreds(true);
    renderPicksContent();
  } catch(e) { toast("Error: "+e.message,"error"); }
};

// Inline "add the missing penalty pick" save for an existing drawn knockout
// pick (super admin only) — merges pen1/pen2 onto the player's saved doc.
window.adminSavePenInline = async function(uid, matchId, group) {
  const _m = MATCHES.find(m => m.id === matchId);
  if (_m && !beforeKickoff(_m)) { toast("Match has kicked off — picks can no longer be changed","error"); return; }
  const p1 = document.getElementById(`pa_${matchId}_${uid}_p1`)?.value ?? "";
  const p2 = document.getElementById(`pa_${matchId}_${uid}_p2`)?.value ?? "";
  if (!validatePenScore(p1) || !validatePenScore(p2)) { toast("Enter both penalty scores (0–5)","error"); return; }
  try {
    await setDoc(doc(db, `predictions_${uid}`, matchId), {
      pen1: parseInt(p1,10), pen2: parseInt(p2,10), group,
      savedAt: serverTimestamp(), setByAdmin: currentUser.uid,
    }, { merge: true });
    toast("Penalty pick saved","success");
    await fetchAllPlayerPreds(true);
    renderPicksContent();
  } catch(e) { toast("Error: "+e.message,"error"); }
};

window.grantOverride = async function() {
  const uid = document.getElementById("admin-override-player").value;
  const matchId = document.getElementById("admin-override-match").value;
  if (!uid||!matchId) { toast("Select player and match","error"); return; }
  const key = `${uid}_${matchId}`;
  try {
    await setDoc(doc(db,"overrides",key),{uid,matchId,open:true,grantedAt:serverTimestamp(),grantedBy:currentUser.uid});
    toast("Override granted!","success");
    renderAdminOverrides();
  } catch(e) { toast("Error: "+e.message,"error"); }
};

window.revokeOverride = async function(id) {
  try { await deleteDoc(doc(db,"overrides",id)); toast("Override revoked","info"); renderAdminOverrides(); }
  catch(e) { toast("Error: "+e.message,"error"); }
};

// ── WHO ADVANCES OVERRIDE ──
function populateAdminAdvMatchSelect() {
  const sel = document.getElementById("admin-adv-match");
  if (!sel) return;
  const prev = sel.value;
  const koMatches = MATCHES.filter(m => KO_GROUPS.includes(m.group));
  sel.innerHTML = `<option value="">Select knockout match…</option>` +
    koMatches.map(m => {
      const { t1, t2 } = resolveMatchTeamNames(m, allResults[m.id]);
      return `<option value="${m.id}">${m.group}: ${escapeHtml(t1)} vs ${escapeHtml(t2)}</option>`;
    }).join("");
  if (prev && koMatches.some(m => m.id === prev)) {
    sel.value = prev;
    onAdminAdvMatchChange();
  }
}

window.onAdminAdvMatchChange = function() {
  const matchId = document.getElementById("admin-adv-match").value;
  const wrap = document.getElementById("admin-adv-teams");
  if (!matchId) { wrap.style.display = "none"; return; }
  const match = MATCHES.find(m => m.id === matchId);
  const result = allResults[matchId];
  const { t1, t2 } = resolveMatchTeamNames(match, result);
  if (t1 === "TBD" || t2 === "TBD") {
    wrap.style.display = "block";
    document.getElementById("admin-adv-btns").innerHTML = "";
    document.getElementById("admin-adv-status").textContent = "Both teams aren't known yet for this match.";
    document.getElementById("admin-adv-clear-btn").style.display = "none";
    return;
  }
  const derived = actualAdvancingTeam({ ...result, advancingOverride: undefined }, t1, t2);
  const override = result?.advancingOverride || null;
  wrap.style.display = "block";
  document.getElementById("admin-adv-btns").innerHTML = [t1, t2].map(team => {
    const isSelected = override ? team === override : team === derived;
    return `<button type="button" class="dig-adv-btn${isSelected?' is-selected':''}" onclick="setAdvancingOverride('${matchId}', ${escapeHtml(JSON.stringify(team))})">${escapeHtml(team)}</button>`;
  }).join("");
  const statusEl = document.getElementById("admin-adv-status");
  if (override) statusEl.textContent = `Override active: ${override} advances (manually set).`;
  else if (derived) statusEl.textContent = `Auto-derived: ${derived} advances (from score/penalties).`;
  else statusEl.textContent = "Not determined yet from the score/penalty data.";
  document.getElementById("admin-adv-clear-btn").style.display = override ? "inline-flex" : "none";
};

window.setAdvancingOverride = async function(matchId, team) {
  try {
    await setDoc(doc(db,"results",matchId), {
      advancingOverride: team, advancingOverrideBy: currentUser.uid, advancingOverrideAt: serverTimestamp(),
    }, { merge: true });
    // Optimistic local update so the UI reflects it immediately, without
    // waiting for the Firestore snapshot round-trip.
    allResults[matchId] = { ...(allResults[matchId]||{}), advancingOverride: team };
    toast(`${escapeHtml(team)} set to advance`, "success");
    onAdminAdvMatchChange();
  } catch(e) { toast("Error: "+e.message, "error"); }
};

window.clearAdvancingOverride = async function() {
  const matchId = document.getElementById("admin-adv-match").value;
  if (!matchId) return;
  try {
    await setDoc(doc(db,"results",matchId), {
      advancingOverride: deleteField(), advancingOverrideBy: deleteField(), advancingOverrideAt: deleteField(),
    }, { merge: true });
    if (allResults[matchId]) delete allResults[matchId].advancingOverride;
    toast("Override cleared — using auto-derived result", "info");
    onAdminAdvMatchChange();
  } catch(e) { toast("Error: "+e.message, "error"); }
};

window.removePlayer = async function(uid,name) {
  if (!(await showConfirm(`Remove player "${name}"? Their predictions are kept but they'll disappear from standings.`, "Remove player"))) return;
  try { await deleteDoc(doc(db,"players",uid)); toast(`${escapeHtml(name)} removed`,"info"); predsCache=null; loadAdminPanel(); }
  catch(e) { toast("Error: "+e.message,"error"); }
};

window.showPage = showPage;
window.loadPicksForce = () => loadPicks(true);

// Service worker for PWA
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// ── NEW-VERSION DETECTION / AUTO-REFRESH ──
// Hosting serves every asset no-cache, but that only helps on a page LOAD:
// a long-lived tab or an installed PWA that's resumed from memory never
// reloads by itself, so users can sit on an old build for days after a
// deploy. Poll the deploy stamp (public/version.json, rewritten by the
// predeploy hook) and, when it changes: reload automatically the moment
// the user returns to the app (nothing in progress to lose), otherwise
// show a persistent "Update" toast they can tap.
let runningVersion = null;
let updateToastShown = false;

async function fetchDeployedVersion() {
  try {
    const r = await fetch('/version.json', { cache: 'no-store' });
    if (!r.ok) return null;
    return (await r.json()).version ?? null;
  } catch { return null; }
}

function safeToAutoReload() {
  // Don't yank the page out from under in-progress work.
  return !Object.keys(pendingEdits).length && !savingMatches.size && !bracketDraftDirty();
}

async function checkForNewVersion(autoReload = false) {
  const v = await fetchDeployedVersion();
  if (v == null) return;
  if (runningVersion == null) { runningVersion = v; return; }
  if (v === runningVersion) return;
  // Nudge the service worker to pick up its new copy too.
  navigator.serviceWorker?.getRegistration?.().then(reg => reg?.update()).catch(() => {});
  if (autoReload && safeToAutoReload()) { location.reload(); return; }
  if (!updateToastShown) {
    updateToastShown = true;
    const el = document.createElement('div');
    el.className = 'toast info update-toast';
    el.innerHTML = `🚀 A new version is available <button class="btn btn-primary btn-xs" onclick="location.reload()">Update</button>`;
    document.getElementById('toast-container').appendChild(el);
  }
}

checkForNewVersion(); // records the version this session is running
setInterval(() => checkForNewVersion(false), 5 * 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkForNewVersion(true);
});
