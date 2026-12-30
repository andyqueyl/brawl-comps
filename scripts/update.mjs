// Weekly data refresh. Pulls recent battles from top players through the official Brawl Stars API,
// turns them into per-map win counts (brawlers, pairs, trios), and refreshes every squad profile.
//
//   BS_API_KEY=... node scripts/update.mjs
//
// The key must be created at developer.brawlstars.com with IP 45.79.218.79 whitelisted, because
// requests go through RoyaleAPI's proxy (set BS_API_BASE=https://api.brawlstars.com/v1 to call
// Supercell directly from a whitelisted machine instead).

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = join(ROOT, "data");
const API = process.env.BS_API_BASE || "https://bsproxy.royaleapi.dev/v1";
const KEY = process.env.BS_API_KEY;
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 20000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 16);
// Last week's counts are kept at half weight, so the data leans on this week but small maps keep a sample.
const DECAY = 0.5;
// Every country with a leaderboard (checked Oct 22, 2026): top 200 each, about 19,800 players in all.
const COUNTRIES = ("global US CA MX BR GB FR DE ES IT TR PL KR JP AU ID PH EG SA AR CL CO PE VE EC UY BO PY CR GT DO PA HN SV NI PR " +
  "PT NL BE CH AT SE NO DK FI IE CZ SK HU RO BG GR HR RS SI UA BY RU KZ UZ AZ GE AM IL AE QA KW BH OM JO LB IQ IR MA DZ TN LY " +
  "NG GH KE ZA ET IN PK BD LK NP MM TH VN MY SG KH LA TW HK CN MO MN NZ").split(" ");
const DUMP = process.env.DUMP_BATTLES; // optional path: also save every counted battle, for offline checks
const COUNTED_TYPES = new Set(["ranked", "soloRanked", "teamRanked"]);
// "ranked" in the API is a trophy game; these two are the Ranked mode (draft with bans).
const RANKED_TYPES = new Set(["soloRanked", "teamRanked"]);
const RANK_TIERS = ["Bronze", "Silver", "Gold", "Diamond", "Mythic", "Legendary", "Masters", "Pro"]; // 3 ranks each, Pro is one

if (!KEY) {
  console.error("BS_API_KEY is not set. Create a key at https://developer.brawlstars.com (whitelist 45.79.218.79).");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = (tag) => encodeURIComponent(tag.startsWith("#") ? tag : "#" + tag);

async function api(path, tries = 4) {
  for (let i = 0; i < tries; i++) {
    let res;
    try {
      res = await fetch(API + path, { headers: { Authorization: "Bearer " + KEY, Accept: "application/json" } });
    } catch (e) {
      await sleep(1000 * 2 ** i);
      continue;
    }
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    if (res.status === 403) {
      const body = await res.text();
      throw new Error("API refused the key (403): " + body + " — check the key and that 45.79.218.79 is whitelisted.");
    }
    await sleep(1000 * 2 ** i);
  }
  return null;
}

async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    })
  );
  return out;
}

async function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  return JSON.parse(await readFile(file, "utf8"));
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value) + "\n");
}

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const round1 = (x) => Math.round(x * 10) / 10;

// ---------- static game data (names, classes, images) from Brawlify's public API ----------

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s&-])[a-z]/g, (c) => c.toUpperCase());

// Brawlify can lag weeks behind on new brawlers. Names come from the official API until it catches up;
// if that call fails, names we already saved are kept.
async function addNewBrawlers(listed) {
  const saved = (await readJson(join(DATA, "game.json"), { brawlers: [] })).brawlers;
  const official = ((await api("/brawlers"))?.items || []).map((b) => ({
    id: b.id, name: titleCase(b.name), cls: "", rarity: "", color: "", img: `https://cdn.brawlify.com/brawlers/borderless/${b.id}.png`,
  }));
  const byId = new Map([...saved, ...official, ...listed].map((b) => [b.id, b]));
  return [...byId.values()].sort((x, y) => y.id - x.id);
}

async function refreshGameData() {
  const get = async (p) => {
    const res = await fetch("https://api.brawlapi.com/v1/" + p, { headers: { "User-Agent": "brawl-comps (github.com/andyqueyl/brawl-comps)" } });
    if (!res.ok) throw new Error("brawlapi " + p + " " + res.status);
    return (await res.json()).list;
  };
  try {
    const [brawlers, maps, modes] = await Promise.all([get("brawlers"), get("maps"), get("gamemodes")]);
    const game = {
      brawlers: brawlers.map((b) => ({ id: b.id, name: b.name, cls: b.class?.name || "", rarity: b.rarity?.name || "", color: b.rarity?.color || "", img: b.imageUrl2 || b.imageUrl })),
      maps: Object.fromEntries(maps.map((m) => [m.id, { name: m.name, mode: m.gameMode?.name || "", img: m.imageUrl }])),
      modes: Object.fromEntries(modes.map((m) => [norm(m.name), { name: m.name, color: m.color, img: m.imageUrl }])),
    };
    game.brawlers = await addNewBrawlers(game.brawlers);
    await writeJson(join(DATA, "game.json"), game);
    console.log(`game data: ${game.brawlers.length} brawlers, ${maps.length} maps`);
  } catch (e) {
    console.warn("Could not refresh game data, keeping the old copy:", e.message);
  }
}

// ---------- battle parsing ----------

function teamBattle(entry) {
  const b = entry.battle;
  if (!b || !Array.isArray(b.teams) || b.teams.length !== 2) return null;
  if (b.result !== "victory" && b.result !== "defeat") return null;
  const mode = entry.event?.mode && entry.event.mode !== "unknown" ? entry.event.mode : b.mode;
  const map = entry.event?.map;
  if (!mode || !map) return null;
  // 3v3 only: 5v5 modes are left out on purpose.
  if (b.teams.some((t) => t.length !== 3)) return null;
  // In Ranked games the API's brawler "trophies" is the player's rank (1 = Bronze I ... 22 = Pro).
  const teams = b.teams.map((t) => t.map((p) => ({ tag: p.tag, id: p.brawler?.id, power: p.brawler?.power, trophies: p.brawler?.trophies })));
  if (teams.some((t) => t.some((p) => !p.id))) return null;
  return { time: entry.battleTime, type: b.type, mode, map, mapId: entry.event?.id || null, result: b.result, teams };
}

const battleKey = (bt) => bt.time + "|" + bt.map + "|" + bt.teams.flat().map((p) => p.tag).sort().join(",");

function combos(ids, k) {
  const out = [];
  const rec = (start, pick) => {
    if (pick.length === k) return out.push(pick.join("-"));
    for (let i = start; i < ids.length; i++) rec(i + 1, [...pick, ids[i]]);
  };
  rec(0, []);
  return out;
}

function addCount(obj, key, win) {
  const c = obj[key] || (obj[key] = [0, 0]);
  c[0] += 1;
  c[1] += win ? 1 : 0;
}

// ---------- meta sample from top players ----------

async function collectMeta() {
  const tags = new Set();
  for (const c of COUNTRIES) {
    const r = await api(`/rankings/${c}/players?limit=200`);
    for (const p of r?.items || []) tags.add(p.tag);
    if (tags.size >= MAX_PLAYERS) break;
  }
  const players = [...tags].slice(0, MAX_PLAYERS);
  console.log(`sampling battle logs of ${players.length} top players`);

  const sampled = new Set(players);
  const dump = [];
  const seen = new Set();
  const maps = {};
  const sideTally = {}; // per mode: [teams with a sampled player facing an unsampled team, their wins]
  // Ranked games are also counted on their own, for the Ranked page (they stay in the main counts too).
  const ranked = {};
  const rankedTally = {};
  const rankTiers = {}; // what ranks these Ranked games were played at (every player in them)
  let rankedBattles = 0;
  let done = 0;
  await pool(players, async (tag) => {
    const log = await api(`/players/${enc(tag)}/battlelog`);
    if (++done % 250 === 0) console.log(`  ${done}/${players.length} logs`);
    for (const entry of log?.items || []) {
      const bt = teamBattle(entry);
      if (!bt || !COUNTED_TYPES.has(bt.type)) continue;
      const key = battleKey(bt);
      if (seen.has(key)) continue;
      seen.add(key);
      const mine = bt.teams.findIndex((t) => t.some((p) => p.tag === tag));
      if (mine < 0) continue;
      const has = bt.teams.map((t) => t.some((p) => sampled.has(p.tag)));
      if (DUMP) dump.push([bt.mode, bt.map, bt.type, bt.teams.map((t) => t.map((p) => p.id)), bt.result === "victory" ? mine : 1 - mine, has, bt.teams.flat().filter((p) => sampled.has(p.tag)).map((p) => p.tag)]);
      countBattle(maps, sideTally, bt, mine, has);
      if (RANKED_TYPES.has(bt.type)) {
        countBattle(ranked, rankedTally, bt, mine, has, true);
        rankedBattles++;
        for (const p of bt.teams.flat()) {
          const tier = RANK_TIERS[Math.ceil((p.trophies || 0) / 3) - 1] || "Pro";
          if (p.trophies >= 1 && p.trophies <= 22) rankTiers[tier] = (rankTiers[tier] || 0) + 1;
        }
      }
    }
  });
  if (DUMP) await writeFile(DUMP, JSON.stringify(dump));
  const edge = debias(maps, sideTally);
  // Ranked gets its own edge: who wins more there differs from trophy games.
  const rankedEdge = debias(ranked, rankedTally);
  return { maps, battles: seen.size, players: players.length, edge, ranked, rankedBattles, rankedEdge, rankTiers };
}

// withVs: also count matchups ("a-b" with a < b: games where a faced b, and a's wins), for the Ranked drafter.
function countBattle(maps, sideTally, bt, mine, has, withVs) {
  const k = bt.mode + "|" + bt.map;
  const m = maps[k] || (maps[k] = { mode: bt.mode, map: bt.map, mapId: bt.mapId, battles: 0, ranked: 0, brawlers: {}, pairs: {}, trios: {}, ...(withVs ? { vs: {} } : {}) });
  m.battles += 1;
  if (RANKED_TYPES.has(bt.type)) m.ranked += 1;
  bt.teams.forEach((team, i) => {
    const win = (i === mine) === (bt.result === "victory");
    // S: this team has a sampled top player and the other doesn't; O: the reverse; N: both do.
    const side = has[i] && has[1 - i] ? 2 : has[i] ? 0 : 1;
    if (side === 0) {
      const t = sideTally[bt.mode] || (sideTally[bt.mode] = [0, 0]);
      t[0] += 1;
      t[1] += win ? 1 : 0;
    }
    const ids = [...new Set(team.map((p) => p.id))].sort((a, b) => a - b);
    for (const id of ids) addSide(m.brawlers, id, side, win);
    for (const pk of combos(ids, 2)) addSide(m.pairs, pk, side, win);
    if (ids.length === 3) addSide(m.trios, ids.join("-"), side, win);
    // Each matchup is counted once, from the side of the lower-id brawler.
    if (withVs) for (const a of ids) for (const b of bt.teams[1 - i].map((p) => p.id)) if (a < b) addSide(m.vs, a + "-" + b, side, win);
  });
}

function addSide(obj, key, side, win) {
  const c = obj[key] || (obj[key] = [0, 0, 0, 0, 0, 0]);
  c[side * 2] += 1;
  c[side * 2 + 1] += win ? 1 : 0;
}

// Every battle here was found through a top player's log, and top players win far more than half their
// games, so whatever they pick looks stronger than it is. Measure how much the side with a sampled player
// wins (per mode), take that edge back out of their games and give it back to the other side's games.
// Games where both teams had a sampled player need no correction. Result: plain [games, wins] counts.
function debias(maps, sideTally) {
  const lg = (w, g) => Math.log((w + 0.5) / (g - w + 0.5));
  const sig = (x) => 1 / (1 + Math.exp(-x));
  const all = Object.values(sideTally).reduce((a, [g, w]) => [a[0] + g, a[1] + w], [0, 0]);
  const hAll = all[0] ? lg(all[1], all[0]) : 0;
  const edge = { all: Math.round(sig(hAll) * 1000) / 10 };
  const hMode = {};
  for (const [mode, [g, w]] of Object.entries(sideTally)) {
    // Modes with few games lean on the overall edge.
    hMode[mode] = (g * lg(w, g) + 300 * hAll) / (g + 300);
    edge[mode] = Math.round(sig(hMode[mode]) * 1000) / 10;
  }
  for (const m of Object.values(maps)) {
    const h = hMode[m.mode] ?? hAll;
    for (const field of ["brawlers", "pairs", "trios", "vs"]) {
      for (const [key, [gS, wS, gO, wO, gN, wN]] of Object.entries(m[field] || {})) {
        let w = wN;
        if (gS) w += gS * sig(lg(wS, gS) - h);
        if (gO) w += gO * sig(lg(wO, gO) + h);
        m[field][key] = [gS + gO + gN, w];
      }
    }
  }
  return edge;
}

// Blend this week's counts with last week's at DECAY weight, then drop thin pair/trio/matchup rows to keep the
// files small. With ~20k players, rows under 8 games were 3/4 of the bytes (8 MB) but under the engine's heavy
// shrinkage (K 100-300) they barely move any estimate.
function blend(fresh, previous) {
  const out = {};
  const keys = new Set([...Object.keys(fresh), ...Object.keys(previous || {})]);
  for (const k of keys) {
    const a = fresh[k];
    const b = previous?.[k];
    const base = a || b;
    const m = { mode: base.mode, map: base.map, mapId: base.mapId || b?.mapId || null, battles: 0, ranked: 0, brawlers: {}, pairs: {}, trios: {}, ...(base.vs ? { vs: {} } : {}) };
    for (const [src, w] of [[a, 1], [b, DECAY]]) {
      if (!src) continue;
      m.battles += src.battles * w;
      m.ranked += (src.ranked || 0) * w;
      for (const field of ["brawlers", "pairs", "trios", "vs"]) {
        if (!src[field] || !m[field]) continue;
        for (const [id, [g, wins]] of Object.entries(src[field])) {
          const c = m[field][id] || (m[field][id] = [0, 0]);
          c[0] += g * w;
          c[1] += wins * w;
        }
      }
    }
    if (m.battles < 2) continue;
    m.battles = round1(m.battles);
    m.ranked = round1(m.ranked);
    for (const [field, min] of [["brawlers", 0.5], ["pairs", 8], ["trios", 8], ["vs", 8]]) {
      for (const [id, c] of Object.entries(m[field] || {})) {
        if (c[0] < min) delete m[field][id];
        else m[field][id] = [round1(c[0]), round1(c[1])];
      }
    }
    out[k] = m;
  }
  return out;
}

// ---------- squad profiles ----------

const battleMs = (t) => Date.parse(t.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/, "$1-$2-$3T$4:$5:$6"));
const KEEP_BATTLES = 1500; // per person, newest kept

// Each person's own games are kept one by one (time, brawler, mode, result, squad mates), so the site can
// weight recent form. The API only shows the last 25 games, which is why the Action refreshes this daily.
async function refreshSquad() {
  const config = await readJson(join(ROOT, "squad.config.json"), { players: [] });
  const history = await readJson(join(DATA, "squad-history.json"), {});
  const squadTags = new Set(config.players.map((p) => p.tag.toUpperCase()));
  const profiles = [];

  for (const member of config.players) {
    const tag = member.tag.toUpperCase();
    const player = await api(`/players/${enc(tag)}`);
    if (!player) {
      console.warn(`  could not load ${member.name} (${tag})`);
      continue;
    }
    const log = await api(`/players/${enc(tag)}/battlelog`);
    const h = history[tag]?.battles ? history[tag] : (history[tag] = { battles: [] });
    const seen = new Map(h.battles.map((b) => [b[0], b]));
    let added = 0;
    for (const entry of log?.items || []) {
      const bt = teamBattle(entry);
      if (!bt || bt.type === "friendly") continue;
      const t = battleMs(bt.time);
      if (!t) continue;
      const isRanked = RANKED_TYPES.has(bt.type) ? 1 : 0;
      // Games logged before Oct 22, 2026 have no Ranked flag; fill it in while they're still in the API's log.
      if (seen.has(t)) { seen.get(t)[5] = isRanked; continue; }
      const team = bt.teams.find((tm) => tm.some((p) => p.tag === tag));
      const me = team.find((p) => p.tag === tag);
      const mates = team.filter((p) => p.tag !== tag && squadTags.has(p.tag)).map((p) => p.tag).sort();
      const row = [t, me.id, bt.mode, bt.result === "victory" ? 1 : 0, mates, isRanked];
      seen.set(t, row);
      h.battles.push(row);
      added++;
    }
    h.battles.sort((a, b) => a[0] - b[0]);
    h.battles = h.battles.slice(-KEEP_BATTLES);
    console.log(`  ${member.name}: ${player.brawlers.length} brawlers, ${added} new games (${h.battles.length} tracked)`);

    profiles.push({
      name: member.name,
      tag,
      ign: player.name,
      trophies: player.trophies,
      highest: player.highestTrophies,
      icon: player.icon?.id || null,
      club: player.club?.name || null,
      ranked: player.rankedRankName ? {
        season: player.rankedSeasonId,
        rank: player.rankedRankName,
        elo: player.rankedElo,
        seasonBest: player.highestSeasonRankedRankName,
        seasonBestElo: player.highestSeasonRankedElo,
        allTimeBest: player.highestAllTimeRankedRankName,
        allTimeBestElo: player.highestAllTimeRankedElo,
      } : null,
      brawlers: player.brawlers.map((b) => ({
        id: b.id,
        power: b.power,
        rank: b.rank,
        trophies: b.trophies,
        highest: b.highestTrophies,
        gadgets: (b.gadgets || []).length,
        starPowers: (b.starPowers || []).length,
        gears: (b.gears || []).length,
        hyper: (b.hyperCharges || []).length,
      })),
      // [time ms, brawler id, mode, won 1/0, squad mates' tags, Ranked game 1/0 (missing on games before Oct 22, 2026)]
      games: h.battles,
    });
  }
  await writeJson(join(DATA, "squad-history.json"), history);
  return profiles;
}

// ---------- main ----------

const started = Date.now();
await refreshGameData();

const rotation = ((await api("/events/rotation")) || []).map((s) => ({
  start: s.startTime,
  end: s.endTime,
  mode: s.event?.mode,
  map: s.event?.map,
  mapId: s.event?.id,
}));

console.log("refreshing squad");
const squad = await refreshSquad();

const updated = new Date().toISOString();
if (!process.env.DUMP_ONLY) {
  await writeJson(join(DATA, "squad.json"), { updated, players: squad });
  // Maps rotate daily, so the live rotation is saved on every run, including the daily squad-only one.
  await writeJson(join(DATA, "rotation.json"), { updated, slots: rotation.filter((r) => !/5v5/i.test(r.mode || "")) });
}

// The Ranked map pool changes each season, so the pool is whatever top players played in Ranked this pull.
// Pool maps get similar counts (~500 each in Oct 2026); a map with a small fraction of that is a stray.
function rankedPool(maps) {
  const counts = Object.values(maps).map((m) => m.battles).sort((a, b) => a - b);
  const median = counts[Math.floor(counts.length / 2)] || 0;
  return Object.values(maps).filter((m) => m.battles >= Math.max(20, median / 4)).map((m) => m.mode + "|" + m.map);
}

async function writeRanked(sample, updated) {
  const prev = await readJson(join(DATA, "ranked.json"), { maps: {} });
  const pool = rankedPool(sample.ranked);
  await writeJson(join(DATA, "ranked.json"), {
    updated,
    sample: { battles: sample.rankedBattles, decay: DECAY, sampledSideWin: sample.rankedEdge, tiers: sample.rankTiers },
    pool,
    maps: blend(sample.ranked, prev.maps),
  });
  console.log(`${sample.rankedBattles} Ranked battles, ${pool.length} maps in the Ranked pool`);
  console.log("Ranked top-player side win rate (removed):", JSON.stringify(sample.rankedEdge));
  console.log("Ranked games by rank (player slots):", JSON.stringify(sample.rankTiers));
}

// SQUAD_ONLY=1 refreshes profiles without re-sampling, e.g. after adding someone mid-week
// (a second meta pull in the same week would count the same battles twice).
if (process.env.DUMP_ONLY) {
  // Analysis run: sample and save raw battles (DUMP_BATTLES) without touching the site's data.
  await collectMeta();
} else if (process.env.RANKED_ONLY) {
  // Start or rebuild ranked.json mid-week without touching meta.json (a second meta pull would double-count).
  await writeRanked(await collectMeta(), updated);
} else if (!process.env.SQUAD_ONLY) {
  const sample = await collectMeta();
  const prev = await readJson(join(DATA, "meta.json"), { maps: {} });
  const maps = blend(sample.maps, prev.maps);
  await writeJson(join(DATA, "meta.json"), {
    updated,
    sample: { players: sample.players, battles: sample.battles, decay: DECAY, sampledSideWin: sample.edge },
    rotation,
    maps,
  });
  console.log(`${sample.battles} new battles across ${Object.keys(sample.maps).length} maps`);
  console.log("top-player side win rate (removed):", JSON.stringify(sample.edge));
  await writeRanked(sample, updated);
}
console.log(`done in ${Math.round((Date.now() - started) / 1000)}s`);
