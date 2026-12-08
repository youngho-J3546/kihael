import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGameState, PHASE } from '../src/core/GameState.js';
import { dispatch } from '../src/core/TurnManager.js';

const dir = fileURLToPath(new URL('../data/', import.meta.url));
const read = (p) => JSON.parse(readFileSync(dir + p, 'utf8'));
export const loadBundle = () => ({
  rules: read('rules.json'), characters: read('characters.json'), abilities: read('abilities.json'),
  monsters: read('monsters.json'), // 엔진 단위 테스트는 칸 번호가 고정된 연습 맵(map_short)을 픽스처로 쓴다. 기본 맵(map_01)은 map.test 에서 따로 검증.
  map: read('maps/map_short.json'),
});

/** 작은 테스트 맵: 0 START → 1 → 2 → 3 → 4 → 5 → 6 → 7 GOAL (직선) */
export const lineMap = (n = 8, extra = {}) => ({
  mapId: 'line', name: 'line', startTileId: 0, goalTileId: n - 1, traps: {},
  tiles: Array.from({ length: n }, (_, i) => ({
    id: i, x: i, y: 0, type: i === 0 ? 'START' : i === n - 1 ? 'GOAL' : 'NORMAL', next: i === n - 1 ? [] : [i + 1], ...(extra[i] ?? {}),
  })),
});

export function makeState({ seed = 'test', map, players, rules = {}, deck = [] } = {}) {
  const bundle = loadBundle();
  if (map) bundle.map = map;
  // 단위 테스트는 좌석 보정(출발 칸·에너지)을 끈 상태가 기본. 보정 자체는 turn.test 에서 따로 검증.
  Object.assign(bundle.rules, { firstPlayer: 'ORDER', turnOrderCompensation: null }, rules);
  return createGameState({
    seed,
    data: bundle,
    players: players ?? [
      { id: 'P1', party: { members: ['iron_warden'] }, deck },
      { id: 'P2', party: { members: ['ember_sage'] }, deck },
    ],
  });
}

/** START_MATCH 후 P1 의 PRE_MOVE_ACTION 까지 진행 */
export function started(opts) {
  const r = dispatch(makeState(opts), { type: 'START_MATCH' });
  if (!r.ok) throw new Error(JSON.stringify(r.events));
  return r.state;
}

/** 유닛의 다음 이동 주사위 고정 */
export function fixMove(state, unitId, value) {
  const s = structuredClone(state);
  s.units[unitId].diceMods.push({ channel: 'MOVE', kind: 'fixedFace', op: 'set', value, expires: 'ROLL' });
  return s;
}

export function mutate(state, fn) {
  const s = structuredClone(state);
  fn(s);
  return s;
}

export const types = (events) => events.map((e) => e.type);
export { PHASE, dispatch };
