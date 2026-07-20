#!/usr/bin/env node
/**
 * Stamps public/version.json at deploy time (firebase.json predeploy hook).
 * The app polls this file to detect that a new build has shipped and
 * refresh long-lived tabs / installed PWAs that never reload on their own.
 * Version = short git sha + timestamp, so redeploys of the same commit
 * still produce a fresh version.
 */
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

let sha = process.env.GITHUB_SHA || "";
if (!sha) {
  try { sha = execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); }
  catch { /* not a git checkout — timestamp alone is enough */ }
}
const version = `${sha ? sha.slice(0, 12) : "nogit"}-${Date.now()}`;
const out = path.join(__dirname, "..", "public", "version.json");
fs.writeFileSync(out, JSON.stringify({ version, deployedAt: new Date().toISOString() }, null, 2) + "\n");
console.log("version.json stamped:", version);
