// 헤드리스 봇 대전 시뮬레이션: 교착/무한루프/예외/승률 밸런스 점검
// 사용: node scripts/simulate.js [games=1000] [players=2] [baseSeed=sim]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGameState } from '../src/core/GameState.js';
import { dispatch, getExpectedActor } from '../src/core/TurnManager.js';
import { BotController, BOT_MODES } from '../src/ai/BotController.js';

const dir = fileURLToPath(new URL('../data/', import.meta.url));
const read = (p) => JSON.parse(readFileSync(dir + p, 'utf8'));
export const loadBundle = (mapId = null) => ({
  rules: read('rules.json'), characters: read('characters.json'), abilities: read('abilities.json'),
  monsters: read('monsters.json'), map: read(`maps/${mapId ?? 'map_01'}.json`),
});

const DECK = ['swift_boots', 'fate_die', 'lucky_charm', 'even_stride', 'blink', 'waypoint', 'gust', 'frost_bolt', 'venom_dart', 'mud_trap',
  'fire_bolt', 'power_strike', 'shatter', 'iron_wall', 'counter_stance', 'battle_cry', 'barrier', 'first_aid', 'mass_heal', 'insight', 'pickpocket'];
export const PARTIES = [
  ['wind_scout', 'iron_warden', 'drum_captain'],
  ['ember_sage', 'dawn_cleric', 'mist_runner'],
  ['tide_lancer', 'dune_hunter', 'grave_monk'],
  ['spark_gunner', 'mist_runner', 'wind_scout'],
];

/** 한 판 실행. parties/modes 는 좌석 순서대로. @returns {{ result, actions, deadlock, error, state, firstPlayerId, combats }} */
export function runGame({ bundle, seed, players = 2, modes, parties = PARTIES, maxActions = 8000, onEvent = null }) {
  const cfg = Array.from({ length: players }, (_, i) => ({
    id: `P${i + 1}`, isBot: true, botMode: modes[i % modes.length], party: { members: parties[i % parties.length] }, deck: DECK,
  }));
  let state = createGameState({ seed, data: bundle, players: cfg });
  const bots = Object.fromEntries(cfg.map((p) => [p.id, new BotController({ mode: p.botMode, seed: `${seed}:${p.id}` })]));
  let actions = 0;
  let firstPlayerId = null;
  let combats = 0;
  try {
    while (state.phase !== 'MATCH_END') {
      if (++actions > maxActions) return { result: null, actions, deadlock: true, state };
      const actor = getExpectedActor(state) ?? cfg[0].id;
      const action = bots[actor].decide(state);
      if (!action) return { result: null, actions, deadlock: true, state };
      const r = dispatch(state, action);
      if (!r.ok) return { result: null, actions, deadlock: true, error: r.events[0].reason, state };
      for (const e of r.events) {
        if (e.type === 'FIRST_PLAYER_DECIDED') firstPlayerId = e.playerId;
        if (e.type === 'COMBAT_START') combats++;
        if (onEvent) onEvent(e, state);
      }
      state = r.state;
    }
  } catch (error) {
    return { result: null, actions, error: error.stack, state };
  }
  return { result: state.result, actions, state, firstPlayerId, combats };
}

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const bump = (o, k, by = 1) => { o[k] = (o[k] ?? 0) + by; };

/**
 * 파티·성향을 판마다 좌석에 돌려 배정해 좌석 효과와 구성 효과를 분리한다.
 * 승률 = 해당 그룹이 참가한 판 중 승리 비율 (무승부 제외 안 함).
 */
export function runSimulation({ games = 1000, players = 2, baseSeed = 'sim', mapId = null, log = false } = {}) {
  const bundle = loadBundle(mapId);
  const st = {
    map: bundle.map.mapId, games, players, finished: 0, deadlocks: 0, errors: 0, draws: 0,
    byType: {}, rounds: [], combats: 0, wins: { seat: {}, first: 0, mode: {}, party: {} }, played: { mode: {}, party: {} }, samples: [],
  };
  for (let g = 0; g < games; g++) {
    const modes = Array.from({ length: players }, (_, i) => BOT_MODES[(g + i) % BOT_MODES.length]);
    const partyIdx = Array.from({ length: players }, (_, i) => (Math.floor(g / BOT_MODES.length) + i) % PARTIES.length);
    const seed = `${baseSeed}-${g}`;
    const r = runGame({ bundle, seed, players, modes, parties: partyIdx.map((i) => PARTIES[i]) });
    if (r.error) { st.errors++; if (st.samples.length < 3) st.samples.push({ seed, error: r.error }); continue; }
    if (r.deadlock) { st.deadlocks++; if (st.samples.length < 3) st.samples.push({ seed, deadlock: true, phase: r.state.phase }); continue; }
    st.finished++;
    st.rounds.push(r.result.turn);
    st.combats += r.combats;
    bump(st.byType, r.result.type);
    modes.forEach((m) => bump(st.played.mode, m));
    partyIdx.forEach((i) => bump(st.played.party, i));
    if (r.result.draw || !r.result.winnerId) { st.draws++; continue; }
    const seat = Number(r.result.winnerId.slice(1)) - 1;
    bump(st.wins.seat, r.result.winnerId);
    if (r.result.winnerId === r.firstPlayerId) st.wins.first++;
    bump(st.wins.mode, modes[seat]);
    bump(st.wins.party, partyIdx[seat]);
    if (log) console.log(seed, r.result.type, r.result.winnerId, modes[seat], `turn ${r.result.turn}`);
  }
  const sorted = [...st.rounds].sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
  return {
    map: st.map, games, players, finished: st.finished, deadlocks: st.deadlocks, errors: st.errors, draws: st.draws,
    byType: Object.fromEntries(Object.entries(st.byType).map(([k, v]) => [k, `${pct(v, st.finished)}%`])),
    rounds: { avg: +(sorted.reduce((a, b) => a + b, 0) / (sorted.length || 1)).toFixed(2), p10: q(0.1), median: q(0.5), p90: q(0.9) },
    combatsPerGame: +(st.combats / (st.finished || 1)).toFixed(2),
    firstMoverWinRate: `${pct(st.wins.first, st.finished)}%  (공정 기준 ${pct(1, players)}%)`,
    seatWinRate: Object.fromEntries(Array.from({ length: players }, (_, i) => [`P${i + 1}`, `${pct(st.wins.seat[`P${i + 1}`] ?? 0, st.finished)}%`])),
    modeWinRate: Object.fromEntries(BOT_MODES.map((m) => [m, `${pct(st.wins.mode[m] ?? 0, st.played.mode[m] ?? 0)}%`])),
    partyWinRate: Object.fromEntries(PARTIES.map((p, i) => [p.join('+'), `${pct(st.wins.party[i] ?? 0, st.played.party[i] ?? 0)}%`])),
    samples: st.samples,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // node scripts/simulate.js [games=1000] [players=2] [baseSeed=sim] [mapId=map_01]
  const [games = '1000', players = '2', baseSeed = 'sim', mapId = 'map_01'] = process.argv.slice(2);
  const t0 = Date.now();
  const { samples, ...summary } = runSimulation({ games: Number(games), players: Number(players), baseSeed, mapId });
  console.log(JSON.stringify(summary, null, 2));
  if (samples.length) console.log('samples:', JSON.stringify(samples, null, 2));
  console.log(`elapsed ${Date.now() - t0}ms`);
  process.exit(summary.errors || summary.deadlocks ? 1 : 0);
}
