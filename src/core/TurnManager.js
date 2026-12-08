// 턴 상태 머신. dispatch(state, action) -> { state, events, ok }
//
// 입력 대기 상태(플레이어/봇 액션 필요): MATCH_INIT, PRE_MOVE_ACTION, MOVING(pending), COMBAT(pending)
// 자동 상태(dispatch 내부 루프가 즉시 진행): TURN_START, DICE_ROLL, MOVING, TILE_EVENT, COMBAT, TURN_END
// 허용되지 않은 액션 → 상태 변경 없이 INVALID_TRANSITION 이벤트만 반환 (ok:false)
// 허용 액션이지만 잘못된 payload → 상태 변경 없이 INVALID_ACTION 이벤트만 반환 (ok:false)

import {
  PHASE, VICTORY, beginTx, commitTx, emit, setPhase, finishMatchTx, checkAnnihilation, judgeTurnLimit,
  getActivePlayerId, getActivePlayer, getUnit, isPlayerEliminated, createTurnCtx, getUnitsOnTile, createGameState,
} from './GameState.js';
import { isAlive, canAct, canMove, getLeader, getEffectiveStats, collectDiceModifiers, firePassivesTx, HOOK } from './CharacterSystem.js';
import {
  drawCardsTx, applyTurnStartDotsTx, tickStatusesTx, resolveTileEventTx, useCardTx,
} from './EffectResolver.js';
import { beginMoveTx, continueMoveTx, chooseBranchTx, resolvePassEncounterTx, MOVE_STATUS, advanceStepsTx } from './MoveEngine.js';
import { startCombatTx, combatUseCardTx, combatPassTx } from './CombatEngine.js';
import { rollDice, sampleFace, normalizeWeights } from './DiceSystem.js';

export const ACTION = Object.freeze({
  START_MATCH: 'START_MATCH',
  SELECT_UNIT: 'SELECT_UNIT',
  USE_CARD: 'USE_CARD',
  ROLL_DICE: 'ROLL_DICE',
  PASS: 'PASS',
  CHOOSE_BRANCH: 'CHOOSE_BRANCH',
  RESOLVE_ENCOUNTER: 'RESOLVE_ENCOUNTER',
});

/** 상태 전이표 (문서/디버그/UI 용). auto: 입력 없이 진행 */
export const TRANSITION_TABLE = Object.freeze([
  { from: 'MATCH_INIT', action: 'START_MATCH', to: ['TURN_START'] },
  { from: 'TURN_START', action: '(auto)', to: ['PRE_MOVE_ACTION', 'TURN_END(기절/전원 행동불가)', 'MATCH_END(DOT 전멸)'] },
  { from: 'PRE_MOVE_ACTION', action: 'SELECT_UNIT | USE_CARD', to: ['PRE_MOVE_ACTION', 'MATCH_END'] },
  { from: 'PRE_MOVE_ACTION', action: 'ROLL_DICE | PASS', to: ['DICE_ROLL', 'TURN_END(빙결/이동불가)'] },
  { from: 'DICE_ROLL', action: '(auto)', to: ['MOVING', 'TURN_END(이동력 0 / immobile)'] },
  { from: 'MOVING', action: '(auto) | CHOOSE_BRANCH | RESOLVE_ENCOUNTER', to: ['MOVING', 'TILE_EVENT', 'MATCH_END(GOAL)'] },
  { from: 'TILE_EVENT', action: '(auto)', to: ['COMBAT', 'TURN_END', 'MATCH_END'] },
  { from: 'COMBAT', action: '(auto) | USE_CARD | PASS', to: ['COMBAT', 'TURN_END', 'MATCH_END'] },
  { from: 'TURN_END', action: '(auto)', to: ['TURN_START', 'MATCH_END(턴 제한/전멸)'] },
  { from: 'MATCH_END', action: '-', to: [] },
]);

/** 현재 상태에서 허용되는 액션 목록 */
export function getAllowedActions(s) {
  switch (s.phase) {
    case PHASE.MATCH_INIT:
      return [ACTION.START_MATCH];
    case PHASE.PRE_MOVE_ACTION:
      return [ACTION.SELECT_UNIT, ACTION.USE_CARD, ACTION.ROLL_DICE, ACTION.PASS];
    case PHASE.MOVING: {
      const k = s.turnCtx.move?.pending?.kind;
      if (k === 'BRANCH_CHOICE') return [ACTION.CHOOSE_BRANCH];
      if (k === 'PASS_ENCOUNTER') return [ACTION.RESOLVE_ENCOUNTER];
      return [];
    }
    case PHASE.COMBAT:
      return s.turnCtx.combat?.pending ? [ACTION.USE_CARD, ACTION.PASS] : [];
    default:
      return [];
  }
}

/** 지금 입력해야 하는 플레이어 (없으면 null) */
export function getExpectedActor(s) {
  if (s.phase === PHASE.COMBAT) return s.turnCtx.combat?.pending?.playerId ?? null;
  if (s.phase === PHASE.PRE_MOVE_ACTION || s.phase === PHASE.MOVING) return getAllowedActions(s).length ? getActivePlayerId(s) : null;
  return null;
}

function reject(state, action, type, reason) {
  return {
    state,
    ok: false,
    events: [{ seq: state.eventSeq, turn: state.turn, phase: state.phase, type, action: action?.type ?? null, reason, rejected: true }],
  };
}

const err = (code) => ({ error: code });

/**
 * 후공 보정 (rules.turnOrderCompensation): 선공 순서상 k번째(0부터) 플레이어에게
 * 시작 에너지 +min(k × energyPerSeat, maxEnergyBonus), 카드 +min(k × cardsPerSeat, maxCardBonus),
 * 출발 칸 +min(k × stepsPerSeat, maxStepBonus) (파티 전원이 최단 경로로 전진).
 */
function applyTurnOrderCompensation(ctx) {
  const s = ctx.s;
  const c = s.rules.turnOrderCompensation;
  if (!c) return;
  const n = s.playerOrder.length;
  for (let k = 1; k < n; k++) {
    const pid = s.playerOrder[(s.activePlayerIndex + k) % n];
    const energy = Math.min(k * (c.energyPerSeat ?? 0), c.maxEnergyBonus ?? Infinity);
    const cards = Math.min(k * (c.cardsPerSeat ?? 0), c.maxCardBonus ?? Infinity);
    const steps = Math.min(k * (c.stepsPerSeat ?? 0), c.maxStepBonus ?? Infinity);
    if (!energy && !cards && !steps) continue;
    const p = s.players[pid];
    p.energy = Math.min(p.energy + energy, s.rules.energy?.max ?? Infinity);
    emit(ctx, 'TURN_ORDER_COMPENSATION', { playerId: pid, seat: k, energy, cards, steps });
    if (cards) drawCardsTx(ctx, pid, cards);
    if (steps) for (const uid of p.unitIds) advanceStepsTx(ctx, uid, steps, { source: 'TURN_ORDER' });
  }
}

// ───────────────────────── 액션 핸들러 (입력 상태) ─────────────────────────
const handlers = {
  START_MATCH(ctx) {
    const s = ctx.s;
    emit(ctx, 'MATCH_STARTED', { players: s.playerOrder, seed: s.seed, mapId: s.map.id });
    for (const pid of s.playerOrder) {
      s.players[pid].energy = s.rules.energy?.start ?? 0;
      drawCardsTx(ctx, pid, s.rules.startingHand);
    }
    firePassivesTx(ctx, HOOK.ON_MATCH_START, Object.keys(s.units), {});
    s.activePlayerIndex = decideFirstPlayer(ctx);
    emit(ctx, 'FIRST_PLAYER_DECIDED', { playerId: getActivePlayerId(s) });
    applyTurnOrderCompensation(ctx);
    setPhase(ctx, PHASE.TURN_START);
  },

  SELECT_UNIT(ctx, { unitId }) {
    const s = ctx.s;
    const u = getUnit(s, unitId);
    if (!u || u.ownerId !== getActivePlayerId(s)) return err('NOT_OWN_UNIT');
    if (!canAct(s, u)) return err('UNIT_CANNOT_ACT');
    s.turnCtx.activeUnitId = unitId;
    emit(ctx, 'UNIT_SELECTED', { unitId });
  },

  USE_CARD(ctx, payload, action) {
    const s = ctx.s;
    if (s.phase === PHASE.COMBAT) {
      const r = combatUseCardTx(ctx, action.playerId ?? s.turnCtx.combat.pending.playerId, payload);
      if (r.error) return r;
      if (r.status === 'DONE') afterCombat(ctx);
      return;
    }
    const r = useCardTx(ctx, getActivePlayerId(s), payload, 'PRE_MOVE', { userUnitId: s.turnCtx.activeUnitId });
    if (r.error) return r;
    // 사용 결과로 활성 유닛이 쓰러졌다면 다른 생존 유닛으로 교체
    if (!isAlive(getUnit(s, s.turnCtx.activeUnitId))) s.turnCtx.activeUnitId = pickDefaultUnit(s)?.id ?? null;
  },

  ROLL_DICE(ctx) {
    const s = ctx.s;
    let u = getUnit(s, s.turnCtx.activeUnitId);
    if (!isAlive(u)) u = pickDefaultUnit(s);
    if (!u) { emit(ctx, 'TURN_SKIPPED', { playerId: getActivePlayerId(s), reason: 'NO_ACTIVE_UNIT' }); setPhase(ctx, PHASE.TURN_END); return; }
    s.turnCtx.activeUnitId = u.id;
    if (!canMove(s, u)) {
      // 빙결/속박 등: DICE_ROLL·MOVING 건너뛰고 TURN_END 로 안전 전이
      emit(ctx, 'MOVE_SKIPPED', { unitId: u.id, reason: 'IMMOBILE' });
      setPhase(ctx, PHASE.TURN_END, 'IMMOBILE');
      return;
    }
    setPhase(ctx, PHASE.DICE_ROLL);
  },

  PASS(ctx, payload, action) {
    if (ctx.s.phase === PHASE.COMBAT) {
      const r = combatPassTx(ctx, action.playerId ?? ctx.s.turnCtx.combat.pending.playerId);
      if (r.error) return r;
      if (r.status === 'DONE') afterCombat(ctx);
      return;
    }
    return handlers.ROLL_DICE(ctx);
  },

  CHOOSE_BRANCH(ctx, { tileId }) {
    return chooseBranchTx(ctx, tileId);
  },

  RESOLVE_ENCOUNTER(ctx, { engage = false, targetId = null }) {
    return resolvePassEncounterTx(ctx, { engage, targetId });
  },
};

function decideFirstPlayer(ctx) {
  const s = ctx.s;
  if (s.rules.firstPlayer !== 'ROLL') return 0;
  const faces = s.rules.dice.faces;
  const w = normalizeWeights(s.rules.dice.defaultWeights, faces).weights;
  let contenders = s.playerOrder.map((_, i) => i);
  for (let round = 0; round < 10 && contenders.length > 1; round++) {
    const rolls = contenders.map((i) => ({ i, v: sampleFace(ctx.rng, faces, w), spd: getLeader(s, s.playerOrder[i]) ? getEffectiveStats(s, getLeader(s, s.playerOrder[i])).spd : 0 }));
    emit(ctx, 'FIRST_PLAYER_ROLL', { rolls: rolls.map((r) => ({ playerId: s.playerOrder[r.i], value: r.v, spd: r.spd })) });
    const best = Math.max(...rolls.map((r) => r.v * 100 + r.spd));
    contenders = rolls.filter((r) => r.v * 100 + r.spd === best).map((r) => r.i);
  }
  return contenders[0];
}

/** 기본 행동 유닛: 이동 가능한 리더 > 이동 가능한 슬롯순 > 행동 가능한 리더/슬롯순 */
function pickDefaultUnit(s) {
  const p = getActivePlayer(s);
  const leader = getLeader(s, p.id);
  const units = p.unitIds.map((id) => s.units[id]);
  if (leader && canMove(s, leader)) return leader;
  return units.find((u) => canMove(s, u)) ?? (leader && canAct(s, leader) ? leader : units.find((u) => canAct(s, u))) ?? null;
}

// ───────────────────────── 자동 상태 처리 ─────────────────────────
function processTurnStart(ctx) {
  const s = ctx.s;
  const pid = getActivePlayerId(s);
  s.turnCtx = createTurnCtx();
  emit(ctx, 'TURN_STARTED', { playerId: pid, turn: s.turn });
  if (isPlayerEliminated(s, pid)) { setPhase(ctx, PHASE.TURN_END, 'ELIMINATED'); return; }
  const p = s.players[pid];
  p.energy = Math.min(s.rules.energy?.max ?? 99, p.energy + (s.rules.energy?.perTurn ?? 0));
  emit(ctx, 'ENERGY_CHANGED', { playerId: pid, energy: p.energy });
  drawCardsTx(ctx, pid, s.rules.drawPerTurn);
  applyTurnStartDotsTx(ctx, pid);
  firePassivesTx(ctx, HOOK.ON_TURN_START, p.unitIds, {});
  if (checkAnnihilation(s) || isPlayerEliminated(s, pid)) { setPhase(ctx, PHASE.TURN_END, 'ELIMINATED'); return; }

  const unit = pickDefaultUnit(s);
  if (!unit) {
    // 기절 등 전원 행동 불가 → 카드도 이동도 불가
    emit(ctx, 'TURN_SKIPPED', { playerId: pid, reason: 'NO_ACTIONABLE_UNIT' });
    setPhase(ctx, PHASE.TURN_END, 'STUNNED');
    return;
  }
  s.turnCtx.activeUnitId = unit.id;
  emit(ctx, 'UNIT_SELECTED', { unitId: unit.id, auto: true });
  setPhase(ctx, PHASE.PRE_MOVE_ACTION);
}

function processDiceRoll(ctx) {
  const s = ctx.s;
  const u = getUnit(s, s.turnCtx.activeUnitId);
  firePassivesTx(ctx, HOOK.ON_BEFORE_DICE_ROLL, [u.id], {});
  const res = rollDice(ctx.rng, {
    faces: s.rules.dice.faces,
    baseWeights: s.rules.dice.defaultWeights,
    modifiers: collectDiceModifiers(s, u, 'MOVE'),
    minValue: s.rules.dice.minMove ?? 0,
    maxValue: s.rules.dice.maxMove ?? null,
    maxDiceCount: s.rules.dice.maxDiceCount ?? 3,
  });
  u.diceMods = u.diceMods.filter((m) => !(m.channel === 'MOVE' && m.expires === 'ROLL'));
  s.turnCtx.roll = res;
  emit(ctx, 'DICE_ROLLED', { unitId: u.id, dice: res.dice, raw: res.raw, value: res.value, weights: res.weights, fallback: res.fallback, trace: res.trace });
  if (res.immobile || res.value <= 0) {
    emit(ctx, 'MOVE_SKIPPED', { unitId: u.id, reason: res.immobile ? 'IMMOBILE' : 'ZERO_MOVE' });
    setPhase(ctx, PHASE.TURN_END);
    return;
  }
  beginMoveTx(ctx, u.id, res.value);
  setPhase(ctx, PHASE.MOVING);
}

function processMoving(ctx) {
  const r = continueMoveTx(ctx);
  if (r === MOVE_STATUS.AWAIT_INPUT) return false;
  if (r === MOVE_STATUS.GOAL) return true; // 루프 상단에서 RACE 승리 처리
  setPhase(ctx, PHASE.TILE_EVENT);
  return true;
}

function processTileEvent(ctx) {
  const s = ctx.s;
  const mv = s.turnCtx.move;
  const u = getUnit(s, s.turnCtx.activeUnitId);
  if (!isAlive(u)) { setPhase(ctx, PHASE.TURN_END); return; }
  firePassivesTx(ctx, HOOK.ON_AFTER_MOVE, [u.id], { steps: mv?.steps ?? 0 });

  let request = null;
  if (mv?.encounterTargetId && isAlive(getUnit(s, mv.encounterTargetId))) {
    request = { kind: 'UNIT', unitId: mv.encounterTargetId };
  } else {
    const skip = collectDiceModifiers(s, u, 'MOVE').some((m) => m.kind === 'skipTileEvent');
    if (!skip) request = resolveTileEventTx(ctx, u.id).combat;
    if (s.turnCtx.goalReached) return; // WARP 로 결승점
    if (!request && isAlive(u)) {
      const foes = getUnitsOnTile(s, u.currentTileId, { excludeOwnerId: u.ownerId });
      const target = foes.sort((a, b) => a.hp - b.hp || (a.id < b.id ? -1 : 1))[0];
      if (target) request = { kind: 'UNIT', unitId: target.id };
    }
  }
  if (request && isAlive(u)) {
    s.turnCtx.combatRequest = request;
    setPhase(ctx, PHASE.COMBAT);
  } else {
    setPhase(ctx, PHASE.TURN_END);
  }
}

function processCombat(ctx) {
  const s = ctx.s;
  if (s.turnCtx.combat?.pending) return false;
  const req = s.turnCtx.combatRequest;
  s.turnCtx.combatRequest = null;
  if (!req) { setPhase(ctx, PHASE.TURN_END); return true; }
  const status = startCombatTx(ctx, s.turnCtx.activeUnitId, req);
  if (status === 'AWAIT_INPUT') return false;
  afterCombat(ctx);
  return true;
}

function afterCombat(ctx) {
  if (ctx.s.phase === PHASE.COMBAT && !ctx.s.turnCtx.combat) setPhase(ctx, PHASE.TURN_END);
}

function processTurnEnd(ctx) {
  const s = ctx.s;
  const pid = getActivePlayerId(s);
  firePassivesTx(ctx, HOOK.ON_TURN_END, s.players[pid].unitIds, {});
  tickStatusesTx(ctx, pid);
  emit(ctx, 'TURN_ENDED', { playerId: pid, turn: s.turn });
  if (checkAnnihilation(s)) return; // 루프 상단에서 처리

  const n = s.playerOrder.length;
  let idx = s.activePlayerIndex;
  let wrapped = false;
  for (let k = 1; k <= n; k++) {
    const cand = (s.activePlayerIndex + k) % n;
    if (s.activePlayerIndex + k >= n) wrapped = true;
    if (!isPlayerEliminated(s, s.playerOrder[cand])) { idx = cand; break; }
  }
  s.activePlayerIndex = idx;
  if (wrapped) {
    s.turn++;
    emit(ctx, 'ROUND_ADVANCED', { turn: s.turn, maxTurns: s.rules.maxTurns });
    if (s.turn > s.rules.maxTurns) {
      s.turn = s.rules.maxTurns;
      finishMatchTx(ctx, judgeTurnLimit(s));
      return;
    }
  }
  setPhase(ctx, PHASE.TURN_START);
}

/** 입력이 필요하거나 경기가 끝날 때까지 자동 상태를 진행 */
function runAuto(ctx) {
  const s = ctx.s;
  for (let guard = 0; guard < 500; guard++) {
    if (s.phase === PHASE.MATCH_END || s.phase === PHASE.MATCH_INIT) return;
    if (s.turnCtx.goalReached) {
      finishMatchTx(ctx, { type: VICTORY.RACE, winnerId: s.turnCtx.goalReached.playerId, unitId: s.turnCtx.goalReached.unitId, draw: false });
      return;
    }
    const wipe = checkAnnihilation(s);
    if (wipe) { finishMatchTx(ctx, wipe); return; }
    switch (s.phase) {
      case PHASE.TURN_START: processTurnStart(ctx); break;
      case PHASE.PRE_MOVE_ACTION: return;
      case PHASE.DICE_ROLL: processDiceRoll(ctx); break;
      case PHASE.MOVING: if (!processMoving(ctx)) return; break;
      case PHASE.TILE_EVENT: processTileEvent(ctx); break;
      case PHASE.COMBAT: if (!processCombat(ctx)) return; break;
      case PHASE.TURN_END: processTurnEnd(ctx); break;
      default: return;
    }
  }
  throw new Error('runAuto guard exceeded (무한 전이 의심)');
}

/**
 * 메인 진입점. action = { type, playerId?, payload? }
 * @returns {{ state, events, ok }}
 */
export function dispatch(state, action) {
  const allowed = getAllowedActions(state);
  if (!action || !allowed.includes(action.type)) {
    return reject(state, action, 'INVALID_TRANSITION', `${state.phase} 에서 ${action?.type} 불가 (허용: ${allowed.join(', ') || '없음'})`);
  }
  const actor = getExpectedActor(state);
  if (action.playerId != null && actor != null && action.playerId !== actor) {
    return reject(state, action, 'INVALID_ACTION', `NOT_YOUR_TURN (expected ${actor})`);
  }
  const ctx = beginTx(state);
  emit(ctx, 'ACTION_ACCEPTED', { action: action.type, playerId: action.playerId ?? actor, payload: action.payload ?? {} });
  const r = handlers[action.type](ctx, action.payload ?? {}, action);
  if (r?.error) return reject(state, action, 'INVALID_ACTION', r.error);
  runAuto(ctx);
  return { ...commitTx(ctx), ok: true };
}

/** 편의: 새 경기 생성 */
export const createMatch = (cfg) => createGameState(cfg);
