// 게임 상태 생성 / 셀렉터 / 트랜잭션 / 승리 판정. UI·DOM 비의존.
//
// 모든 코어 변경은 트랜잭션으로 이뤄진다:
//   const ctx = beginTx(state)  -> ctx.s(깊은 복사본), ctx.events[], ctx.rng
//   ...ctx 수준 함수(xxxTx) 들이 ctx.s 를 변경하고 emit()...
//   commitTx(ctx)               -> { state: 새 상태, events }
// 입력 state 는 절대 변경되지 않으므로 외부에서 보면 (state, action) -> (state', events) 순수 함수다.

import { SeededRNG } from './SeededRNG.js';
import { buildMap } from './MapGraph.js';
import { createUnit, validateParty, getLeader, isAlive } from './CharacterSystem.js';
import { assertValidGameData } from './DataValidator.js';

export const STATE_VERSION = 1;

export const PHASE = Object.freeze({
  MATCH_INIT: 'MATCH_INIT',
  TURN_START: 'TURN_START',
  PRE_MOVE_ACTION: 'PRE_MOVE_ACTION',
  DICE_ROLL: 'DICE_ROLL',
  MOVING: 'MOVING',
  TILE_EVENT: 'TILE_EVENT',
  COMBAT: 'COMBAT',
  TURN_END: 'TURN_END',
  MATCH_END: 'MATCH_END',
});

/** 허용되는 페이즈 전이 그래프. setPhase 가 이를 강제한다 (엔진 버그 조기 검출). */
export const PHASE_GRAPH = Object.freeze({
  MATCH_INIT: ['TURN_START'],
  TURN_START: ['PRE_MOVE_ACTION', 'TURN_END', 'MATCH_END'],
  PRE_MOVE_ACTION: ['DICE_ROLL', 'TILE_EVENT', 'TURN_END', 'MATCH_END'],
  DICE_ROLL: ['MOVING', 'TILE_EVENT', 'TURN_END', 'MATCH_END'],
  MOVING: ['TILE_EVENT', 'TURN_END', 'MATCH_END'],
  TILE_EVENT: ['COMBAT', 'TURN_END', 'MATCH_END'],
  COMBAT: ['TURN_END', 'MATCH_END'],
  TURN_END: ['TURN_START', 'MATCH_END'],
  MATCH_END: [],
});

export const VICTORY = Object.freeze({ RACE: 'RACE', ANNIHILATION: 'ANNIHILATION', TURN_LIMIT: 'TURN_LIMIT' });

const listOf = (data, key) => (Array.isArray(data) ? data : data?.[key] ?? []);
const byId = (list) => Object.fromEntries(list.map((x) => [x.id, x]));

/**
 * @param {object} cfg
 * @param {string|number} cfg.seed
 * @param {object} cfg.data  { rules, characters, abilities, monsters, map }
 * @param {Array<{id,name?,isBot?,botMode?,party:{members:string[],leaderIndex?:number}|string[],deck:string[]}>} cfg.players
 */
export function createGameState({ seed = 1, data, players, validate = true }) {
  if (validate) assertValidGameData(data);
  const { rules } = data;
  const map = buildMap(data.map, { monsterIds: new Set(listOf(data.monsters, 'monsters').map((m) => m.id)) });
  const defs = {
    characters: byId(listOf(data.characters, 'characters')),
    passives: byId(listOf(data.characters, 'passives')),
    abilities: byId(listOf(data.abilities, 'abilities')),
    monsters: byId(listOf(data.monsters, 'monsters')),
  };
  if (!Array.isArray(players) || players.length < rules.minPlayers || players.length > rules.maxPlayers) {
    throw new Error(`플레이어 수는 ${rules.minPlayers}~${rules.maxPlayers}명이어야 합니다`);
  }

  const rng = new SeededRNG(seed);
  const units = {};
  const playerMap = {};
  for (const p of players) {
    if (!p.id || playerMap[p.id]) throw new Error(`플레이어 id 누락/중복: ${p.id}`);
    const party = Array.isArray(p.party) ? { members: p.party } : p.party;
    const check = validateParty(rules, defs.characters, party);
    if (!check.ok) throw new Error(`[${p.id}] 파티 편성 오류: ${check.errors.map((e) => e.message).join(', ')}`);
    for (const c of p.deck ?? []) if (!defs.abilities[c]) throw new Error(`[${p.id}] 알 수 없는 카드: ${c}`);

    const unitIds = party.members.map((charId, slot) => {
      const id = `${p.id}:${slot}`;
      units[id] = createUnit({ id, ownerId: p.id, slot, def: defs.characters[charId], startTileId: map.startTileId });
      return id;
    });
    playerMap[p.id] = {
      id: p.id,
      name: p.name ?? p.id,
      isBot: !!p.isBot,
      botMode: p.botMode ?? 'BALANCED',
      unitIds,
      leaderId: unitIds[party.leaderIndex ?? 0] ?? unitIds[0],
      deck: rng.shuffle(p.deck ?? []),
      hand: [],
      discard: [],
      energy: 0,
      wiped: false,
    };
  }

  return {
    version: STATE_VERSION,
    seed: String(seed),
    rngState: rng.state,
    turn: 1,
    phase: PHASE.MATCH_INIT,
    playerOrder: players.map((p) => p.id),
    activePlayerIndex: 0,
    players: playerMap,
    units,
    map,
    rules: structuredClone(rules),
    defs,
    turnCtx: createTurnCtx(),
    result: null,
    eventSeq: 0,
  };
}

export function createTurnCtx() {
  return { activeUnitId: null, cardsUsed: 0, roll: null, move: null, combatRequest: null, combat: null, goalReached: null };
}

// ───────────────────────── 셀렉터 ─────────────────────────
export const getActivePlayerId = (s) => s.playerOrder[s.activePlayerIndex];
export const getActivePlayer = (s) => s.players[getActivePlayerId(s)];
export const getUnit = (s, id) => (id == null ? null : s.units[id] ?? null);
export const getTile = (s, id) => s.map.tiles[id] ?? null;
export const getPartyUnits = (s, playerId) => (s.players[playerId]?.unitIds ?? []).map((id) => s.units[id]);
export const getAlivePartyUnits = (s, playerId) => getPartyUnits(s, playerId).filter(isAlive);
export const isPlayerEliminated = (s, playerId) => getAlivePartyUnits(s, playerId).length === 0;
export const getEnemyUnits = (s, playerId) =>
  Object.values(s.units).filter((u) => u.ownerId !== playerId && isAlive(u));
export function getUnitsOnTile(s, tileId, { excludeOwnerId = null, aliveOnly = true } = {}) {
  return Object.values(s.units).filter(
    (u) => u.currentTileId === tileId && (!aliveOnly || isAlive(u)) && u.ownerId !== excludeOwnerId,
  );
}

// ───────────────────────── 트랜잭션 ─────────────────────────
export function beginTx(state) {
  const s = structuredClone(state);
  return { s, events: [], rng: SeededRNG.fromState(s.rngState), hookDepth: 0 };
}

export function commitTx(ctx) {
  ctx.s.rngState = ctx.rng.state;
  return { state: ctx.s, events: ctx.events };
}

/** fn(ctx) 를 트랜잭션으로 실행하는 순수 래퍼 */
export function runTx(state, fn) {
  const ctx = beginTx(state);
  const value = fn(ctx);
  return { ...commitTx(ctx), value };
}

export function emit(ctx, type, payload = {}) {
  const e = { seq: ++ctx.s.eventSeq, turn: ctx.s.turn, phase: ctx.s.phase, type, ...payload };
  ctx.events.push(e);
  return e;
}

export function setPhase(ctx, next, reason = null) {
  const cur = ctx.s.phase;
  if (cur === next) return;
  if (!PHASE_GRAPH[cur]?.includes(next)) throw new Error(`illegal phase transition ${cur} -> ${next}`);
  ctx.s.phase = next;
  emit(ctx, 'PHASE_CHANGED', { from: cur, to: next, reason });
}

// ───────────────────────── 승리 판정 ─────────────────────────
/** 턴 제한 판정용 순위: 결승점 최단 잔여 거리 ASC > 생존 캐릭터 수 DESC > 잔여 HP 비율 DESC */
export function computeStandings(s) {
  const rows = s.playerOrder.map((pid) => {
    const units = getPartyUnits(s, pid);
    const alive = units.filter(isAlive);
    const dists = alive.map((u) => s.map.distanceToGoal[u.currentTileId]).filter((d) => d != null);
    const hp = units.reduce((a, u) => a + Math.max(0, u.hp), 0);
    const max = units.reduce((a, u) => a + u.baseStats.maxHp, 0);
    return {
      playerId: pid,
      distance: dists.length ? Math.min(...dists) : null,
      aliveCount: alive.length,
      hpRatio: max ? Math.round((hp / max) * 1000) / 1000 : 0,
    };
  });
  return rows.sort(compareStanding);
}

export function compareStanding(a, b) {
  const da = a.distance ?? Infinity;
  const db = b.distance ?? Infinity;
  if (da !== db) return da - db;
  if (a.aliveCount !== b.aliveCount) return b.aliveCount - a.aliveCount;
  return b.hpRatio - a.hpRatio;
}

export function checkAnnihilation(s) {
  if (s.playerOrder.length < 2) return null;
  const remaining = s.playerOrder.filter((pid) => !isPlayerEliminated(s, pid));
  if (remaining.length > 1) return null;
  return { type: VICTORY.ANNIHILATION, winnerId: remaining[0] ?? null, draw: remaining.length === 0 };
}

export function judgeTurnLimit(s) {
  const standings = computeStandings(s);
  const tie = standings.length > 1 && compareStanding(standings[0], standings[1]) === 0;
  return { type: VICTORY.TURN_LIMIT, winnerId: tie ? null : standings[0].playerId, draw: tie, standings };
}

export function finishMatchTx(ctx, result) {
  if (ctx.s.phase === PHASE.MATCH_END) return;
  ctx.s.result = { ...result, turn: ctx.s.turn, standings: result.standings ?? computeStandings(ctx.s) };
  setPhase(ctx, PHASE.MATCH_END, result.type);
  emit(ctx, 'MATCH_ENDED', { result: ctx.s.result });
}

export { getLeader, isAlive };

// ───────────────────────── 직렬화 (온라인/리플레이) ─────────────────────────
export const serializeState = (s) => JSON.stringify(s);
export function deserializeState(json) {
  const s = JSON.parse(json);
  if (s.version !== STATE_VERSION) throw new Error(`state version mismatch: ${s.version} != ${STATE_VERSION}`);
  return s;
}
