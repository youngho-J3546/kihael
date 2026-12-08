// 헤드리스 봇 대전 시뮬레이션: 교착/무한루프/예외/승률 밸런스 점검
// 사용: node scripts/simulate.js [games=1000] [players=2] [baseSeed=sim]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGameState } from '../src/core/GameState.js';
import { dispatch, getExpectedActor } from '../src/core/TurnManager.js';
import { BotController, BOT_MODES } from '../src/ai/BotController.js';

const dir = fileURLToPath(new URL('../data/', import.meta.url));
const read = (p) => JSON.parse(readFileSync(dir + p, 'utf8'));
export const loadBundle = () => ({
  rules: read('rules.json'), characters: read('characters.json'), abilities: read('abilities.json'),
  monsters: read('monsters.json'), map: read('maps/map_01.json'),
});

const DECK = ['swift_boots', 'fate_die', 'lucky_charm', 'even_stride', 'blink', 'waypoint', 'gust', 'frost_bolt', 'venom_dart', 'mud_trap',
  'fire_bolt', 'power_strike', 'shatter', 'iron_wall', 'counter_stance', 'battle_cry', 'barrier', 'first_aid', 'mass_heal', 'insight', 'pickpocket'];
export const PARTIES = [
  ['wind_scout', 'iron_warden', 'drum_captain'],
  ['ember_sage', 'dawn_cleric', 'mist_runner'],
  ['tide_lancer', 'dune_hunter', 'grave_monk'],
  ['spark_gunner', 'mist_runner', 'wind_scout'],
];

/** 한 판 실행. @returns {{ result, actions, deadlock, error, state }} */
export function runGame({ bundle, seed, players = 2, modes, maxActions = 5000 }) {
  const cfg = Array.from({ length: players }, (_, i) => ({
    id: `P${i + 1}`, isBot: true, botMode: modes[i % modes.length], party: { members: PARTIES[i % PARTIES.length] }, deck: DECK,
  }));
  let state = createGameState({ seed, data: bundle, players: cfg });
  const bots = Object.fromEntries(cfg.map((p) => [p.id, new BotController({ mode: p.botMode, seed: `${seed}:${p.id}` })]));
  let actions = 0;
  try {
    while (state.phase !== 'MATCH_END') {
      if (++actions > maxActions) return { result: null, actions, deadlock: true, state };
      const actor = getExpectedActor(state) ?? cfg[0].id;
      const action = bots[actor].decide(state);
      if (!action) return { result: null, actions, deadlock: true, state };
      const r = dispatch(state, action);
      if (!r.ok) return { result: null, actions, deadlock: true, error: r.events[0].reason, state };
      state = r.state;
    }
  } catch (error) {
    return { result: null, actions, error: error.stack, state };
  }
  return { result: state.result, actions, state };
}

export function runSimulation({ games = 1000, players = 2, baseSeed = 'sim', modes = null, log = false } = {}) {
  const bundle = loadBundle();
  const stats = { games, finished: 0, deadlocks: 0, errors: 0, byType: {}, bySeat: {}, byMode: {}, draws: 0, totalTurns: 0, totalActions: 0, samples: [] };
  for (let g = 0; g < games; g++) {
    const m = modes ?? Array.from({ length: players }, (_, i) => BOT_MODES[(g + i) % BOT_MODES.length]);
    const seed = `${baseSeed}-${g}`;
    const r = runGame({ bundle, seed, players, modes: m });
    stats.totalActions += r.actions;
    if (r.error) { stats.errors++; if (stats.samples.length < 3) stats.samples.push({ seed, error: r.error }); continue; }
    if (r.deadlock) { stats.deadlocks++; if (stats.samples.length < 3) stats.samples.push({ seed, deadlock: true, phase: r.state.phase }); continue; }
    stats.finished++;
    stats.totalTurns += r.result.turn;
    stats.byType[r.result.type] = (stats.byType[r.result.type] ?? 0) + 1;
    if (r.result.draw || !r.result.winnerId) { stats.draws++; continue; }
    const seat = r.result.winnerId;
    stats.bySeat[seat] = (stats.bySeat[seat] ?? 0) + 1;
    const mode = m[Number(seat.slice(1)) - 1];
    stats.byMode[mode] = (stats.byMode[mode] ?? 0) + 1;
    if (log) console.log(seed, r.result.type, seat, mode, `turn ${r.result.turn}`);
  }
  stats.avgTurns = stats.finished ? +(stats.totalTurns / stats.finished).toFixed(2) : 0;
  stats.avgActions = +(stats.totalActions / games).toFixed(1);
  return stats;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [games = '1000', players = '2', baseSeed = 'sim'] = process.argv.slice(2);
  const t0 = Date.now();
  const stats = runSimulation({ games: Number(games), players: Number(players), baseSeed });
  const { samples, totalTurns, totalActions, ...summary } = stats;
  console.log(JSON.stringify(summary, null, 2));
  if (samples.length) console.log('samples:', JSON.stringify(samples, null, 2));
  console.log(`elapsed ${Date.now() - t0}ms`);
  process.exit(stats.errors || stats.deadlocks ? 1 : 0);
}
