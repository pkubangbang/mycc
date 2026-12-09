// Simulation: new stop-guard model vs current guard, after team review.
// Review fixes applied (formula-critic NEEDS-CHANGE + formula-advocate):
//  - baseline eps swept {0.5 stress, 0.1, 0.05, 0.01}; 0.5 labeled stress-only
//  - two baseline arms: oracle-pick (argmin true remaining) and random-pick
//  - stop eligibility from OBSERVABLES only (verified status + noisy d),
//    never the simulator's `remaining` ground truth
//  - metrics: falseStops, falseHolds, mean/std/p95/max rounds, paired deltas
//  - repulsion capped at CAP=100 (matches open-leaf CAP semantics)
//  - stalls = consecutive no-progress holds (no remaining decrease/artifact)
//  - cloned RNG per arm (same seed => identical stochastic draws, paired)
//  - non-degenerate u: L=3 sub-leaves per branch, u = artifact-less/L
// Run: node docs/loop/sim-stop-guard.mjs

const REPEL = 1;
const CAP = 100;
const L = 3;            // sub-leaves per branch (advocate's fix)
const SEEDS = 300;
const MAX_ROUNDS = 200; // sim-only bound, not a guard cap

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const cloneRng = (seed) => mulberry32(seed);

function makeScenario(rng) {
  const n = 3 + Math.floor(rng() * 4);
  const branches = [];
  for (let i = 0; i < n; i++) {
    branches.push({
      remaining: 1 + Math.floor(rng() * 5),   // 1..5 rounds of work
      p: 0.25 + rng() * 0.7,
      leafArtifacts: new Array(L).fill(false), // observable evidence
    });
  }
  return { branches };
}

// ---------- new model ----------
// Observable node state: verified flag, noisy LLM distance estimate d,
// u = artifact-less sub-leaf fraction (non-degenerate). No ground truth
// (`remaining`) is ever read by the guard logic.
function runNewModel(scenario, rng, sigma) {
  const nodes = scenario.branches.map((b, i) => ({
    id: i, p: b.p, hiddenRemaining: b.remaining, hiddenLeaves: b.leafArtifacts,
    verified: false,
    d: b.remaining + (rng() * 2 - 1) * sigma,
    updatedRound: 0,
  }));
  const uOf = (n) => n.hiddenLeaves.filter((a) => !a).length / L;
  let round = 1, holds = 0, noProgressHolds = 0, stalls = 0, falseStops = 0, falseHolds = 0;
  while (round <= MAX_ROUNDS) {
    // round repulsion on stale, unverified nodes; u unchanged; capped at CAP
    for (const n of nodes) {
      if (!n.verified && n.updatedRound !== round) n.d = Math.min(CAP, n.d + REPEL);
    }
    // STOP decision from observables only: some verified branch with d <= 0
    const anyZero = nodes.some((n) => n.verified && n.d <= 0);
    const trulyDone = nodes.some((n) => n.hiddenRemaining === 0);
    if (anyZero) {
      if (!trulyDone) falseStops++;
      return { rounds: round, holds, stalls, falseStops, falseHolds }; // A: return the real counter
    }
    if (trulyDone) falseHolds++; // guard holds despite a verified branch -> stall mode
    // pick argmin ed
    let pick = null, best = Infinity;
    for (const n of nodes) {
      const u = uOf(n);
      const ed = n.d * (1 - u) + 100 * u;
      if (ed < best) { best = ed; pick = n; }
    }
    if (!pick) break;
    const before = pick.hiddenRemaining;
    const artifactsBefore = pick.hiddenLeaves.filter(Boolean).length;
    pick.updatedRound = round;
    if (rng() < pick.p) {
      pick.hiddenRemaining = Math.max(0, pick.hiddenRemaining - 1);
      const li = Math.floor(rng() * L);
      pick.hiddenLeaves[li] = true;
      if (pick.hiddenRemaining === 0) pick.verified = true;
    }
    // C: per locked formula, a VERIFIED leaf reads exactly d=0; an open node's
    // LLM estimate is an independent noisy observation of its evidence
    // (artifact count), NOT anchored on the hidden remaining work.
    if (pick.verified) pick.d = 0;
    else {
      const evidence = pick.hiddenLeaves.filter(Boolean).length;
      pick.d = Math.max(0, evidence + (rng() * 2 - 1) * sigma);
    }
    holds++;
    if (pick.hiddenRemaining === before && pick.hiddenLeaves.filter(Boolean).length === artifactsBefore) {
      noProgressHolds++;
      if (noProgressHolds >= 3) stalls++;
    } else noProgressHolds = 0;
    round++;
  }
  return { rounds: MAX_ROUNDS, holds, stalls, falseStops, falseHolds };
}

// ---------- baseline arms ----------
function runBaseline(scenario, rng, epsStop, epsHold, oraclePick) {
  const work = scenario.branches.map((b) => b.remaining);
  const ps = scenario.branches.map((b) => b.p);
  let round = 1, holds = 0, falseStops = 0, falseHolds = 0;
  while (round <= MAX_ROUNDS) {
    const done = work.some((w) => w === 0);
    const llmSaysStop = done ? rng() >= epsHold : rng() < epsStop;
    if (llmSaysStop) {
      if (!done) falseStops++;
      return { rounds: round, holds, falseStops, falseHolds: 0 };
    }
    if (done) falseHolds++;
    holds++;
    const i = oraclePick
      ? work.indexOf(Math.min(...work))
      : Math.floor(rng() * work.length);
    if (rng() < ps[i]) work[i] = Math.max(0, work[i] - 1);
    round++;
  }
  return { rounds: MAX_ROUNDS, holds, falseStops, falseHolds };
}

// ---------- stats ----------
function stats(vals) {
  const n = vals.length;
  const mean = vals.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const sorted = [...vals].sort((a, b) => a - b);
  return { mean: +mean.toFixed(2), sd: +sd.toFixed(2), p95: sorted[Math.floor(0.95 * n)], max: sorted[n - 1] };
}

// ---------- run paired comparison ----------
const EPS_SWEEP = [[0.5, 0.5, "stress"], [0.1, 0.1, ""], [0.05, 0.05, ""], [0.01, 0.01, ""]];
const SIGMA = 0.3;
const arms = { new: [], baseOracle: [], baseRandom: [] };
for (const [es, eh, label] of EPS_SWEEP) {
  arms[`baseOracle${label || "_" + es}`] = [];
  arms[`baseRandom${label || "_" + es}`] = [];
}
const pairedDelta = { new: [] };
for (let seed = 1; seed <= SEEDS; seed++) {
  const scenario = makeScenario(mulberry32(seed));
  // B: every arm faces IDENTICAL stochastic draws (same per-arm RNG seed)
  const rNew = runNewModel(scenario, cloneRng(seed * 7 + 1), SIGMA);
  arms.new.push(rNew);
  pairedDelta.new.push(rNew.rounds + 100 * rNew.falseStops);
  for (const [es, eh, label] of EPS_SWEEP) {
    const key = (label || "_" + es);
    const ro = runBaseline(scenario, cloneRng(seed * 7 + 1), es, eh, true);
    const rr = runBaseline(scenario, cloneRng(seed * 7 + 1), es, eh, false);
    arms[`baseOracle${key}`].push(ro);
    arms[`baseRandom${key}`].push(rr);
    pairedDelta[`oracle${key}`] = pairedDelta[`oracle${key}`] || [];
    pairedDelta[`random${key}`] = pairedDelta[`random${key}`] || [];
    pairedDelta[`oracle${key}`].push(ro.rounds + 100 * ro.falseStops);
    pairedDelta[`random${key}`].push(rr.rounds + 100 * rr.falseStops);
  }
}
const M = (r) => ({ rounds: stats(r.map((x) => x.rounds)), falseStops: +(r.reduce((a, x) => a + x.falseStops, 0) / r.length).toFixed(3), falseHolds: +(r.reduce((a, x) => a + x.falseHolds, 0) / r.length).toFixed(3) });
console.log(`seeds=${SEEDS} sigma=${SIGMA}  paired arms share scenario + RNG seed per arm`);
console.log(`\nNEW MODEL: rounds mean/sd/p95/max = ${M(arms.new).rounds.mean}/${M(arms.new).rounds.sd}/${M(arms.new).rounds.p95}/${M(arms.new).rounds.max}  falseStops=${M(arms.new).falseStops}  falseHolds=${M(arms.new).falseHolds}`);
for (const [es, eh, label] of EPS_SWEEP) {
  const tag = label ? `stress ${es}/${eh}` : `eps ${es}/${eh}`;
  const o = M(arms[`baseOracle${label || "_" + es}`]);
  const r = M(arms[`baseRandom${label || "_" + es}`]);
  console.log(`\nBASELINE oracle-pick [${tag}]: rounds ${o.rounds.mean} (p95 ${o.rounds.p95}, max ${o.rounds.max})  falseStops=${o.falseStops}  falseHolds=${o.falseHolds}`);
  console.log(`BASELINE random-pick [${tag}]: rounds ${r.rounds.mean} (p95 ${r.rounds.p95}, max ${r.rounds.max})  falseStops=${r.falseStops}  falseHolds=${r.falseHolds}`);
}
const util = (arr) => (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2);
console.log(`\nutility (rounds + 100*falseStops) mean: new=${util(pairedDelta.new)}`);
for (const [es, , label] of EPS_SWEEP) {
  const key = label || "_" + es;
  console.log(`  baseline oracle [${label || es}] = ${util(pairedDelta[`oracle${key}`])}   random [${label || es}] = ${util(pairedDelta[`random${key}`])}`);
}
