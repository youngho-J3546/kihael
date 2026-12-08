// 1칸씩 순차 이동, 분기 선택, 지나치기 조우, 순환 가드, GOAL 즉시 판정, 후퇴/전진/워프.
//
// 이동 진행 상태 (s.turnCtx.move):
//   { unitId, total, remaining, steps, startTileId, path[], visitedTileIds[], pending, chosenNext,
//     encounterTargetId, arrived, goal, haltReason }
// pending:
//   { kind:'BRANCH_CHOICE', unitId, fromTileId, options:[{tileId,label,direction,distanceToGoal,type}] }
//   { kind:'PASS_ENCOUNTER', unitId, tileId, targets:[unitId] }

import { emit, getUnit, runTx, getUnitsOnTile, getLeader } from './GameState.js';
import { isAlive, collectDiceModifiers } from './CharacterSystem.js';
import { TILE, isGoal, nextTilesOf, nextStepTowardGoal, directionOf } from './MapGraph.js';
import { changeHpTx } from './EffectResolver.js';

export const MOVE_STATUS = Object.freeze({ AWAIT_INPUT: 'AWAIT_INPUT', ARRIVED: 'ARRIVED', GOAL: 'GOAL' });

/** GOAL 진입 처리: goalRule(ANY_MEMBER | LEADER_ONLY) 충족 시 turnCtx.goalReached 기록 (TurnManager 가 즉시 승리 처리) */
function touchGoalTx(ctx, unitId) {
  const s = ctx.s;
  const u = s.units[unitId];
  const rule = s.rules.party?.goalRule ?? 'ANY_MEMBER';
  if (rule === 'LEADER_ONLY' && getLeader(s, u.ownerId)?.id !== unitId) {
    emit(ctx, 'GOAL_TOUCHED', { unitId, counted: false, reason: 'NOT_LEADER' });
    return false;
  }
  if (!s.turnCtx.goalReached) s.turnCtx.goalReached = { unitId, playerId: u.ownerId };
  emit(ctx, 'GOAL_REACHED', { unitId, playerId: u.ownerId, tileId: u.currentTileId });
  return true;
}

function placeUnit(ctx, u, tileId) {
  const limit = ctx.s.rules.move?.historyLimit ?? 32;
  u.moveHistory.push(u.currentTileId);
  if (u.moveHistory.length > limit) u.moveHistory.shift();
  u.currentTileId = tileId;
}

export function beginMoveTx(ctx, unitId, movePoints, { source = 'DICE' } = {}) {
  const u = getUnit(ctx.s, unitId);
  ctx.s.turnCtx.move = {
    unitId,
    total: movePoints,
    remaining: movePoints,
    steps: 0,
    startTileId: u.currentTileId,
    path: [u.currentTileId],
    visitedTileIds: [u.currentTileId],
    pending: null,
    chosenNext: null,
    encounterTargetId: null,
    arrived: false,
    goal: false,
    haltReason: null,
  };
  emit(ctx, 'MOVE_STARTED', { unitId, movePoints, fromTileId: u.currentTileId, source });
}

function arrive(ctx, mv, reason = 'NO_MOVE_LEFT') {
  mv.arrived = true;
  mv.remaining = 0;
  mv.haltReason = mv.haltReason ?? reason;
  const u = ctx.s.units[mv.unitId];
  emit(ctx, 'MOVE_ENDED', { unitId: mv.unitId, tileId: u.currentTileId, steps: mv.steps, reason: mv.haltReason });
  return MOVE_STATUS.ARRIVED;
}

/** 남은 이동력을 1칸씩 소비. 입력이 필요하면 AWAIT_INPUT 으로 멈춘다 */
export function continueMoveTx(ctx) {
  const s = ctx.s;
  const mv = s.turnCtx.move;
  if (!mv || mv.arrived) return mv?.goal ? MOVE_STATUS.GOAL : MOVE_STATUS.ARRIVED;
  if (mv.pending) return MOVE_STATUS.AWAIT_INPUT;
  const maxSteps = s.rules.move?.maxStepsPerTurn ?? 64;

  for (;;) {
    const u = s.units[mv.unitId];
    if (!isAlive(u)) return arrive(ctx, mv, 'UNIT_DOWN');
    if (mv.remaining <= 0) return arrive(ctx, mv);
    if (mv.steps >= maxSteps) {
      emit(ctx, 'MOVE_GUARD_HALT', { unitId: u.id, steps: mv.steps, maxSteps });
      return arrive(ctx, mv, 'STEP_GUARD');
    }

    const options = nextTilesOf(s.map, u.currentTileId);
    if (!options.length) {
      emit(ctx, 'MOVE_DEAD_END', { unitId: u.id, tileId: u.currentTileId });
      return arrive(ctx, mv, 'DEAD_END');
    }

    let nextId;
    if (mv.chosenNext != null && options.includes(mv.chosenNext)) nextId = mv.chosenNext;
    else if (options.length === 1) nextId = options[0];
    else {
      const from = s.map.tiles[u.currentTileId];
      mv.pending = {
        kind: 'BRANCH_CHOICE',
        unitId: u.id,
        fromTileId: from.id,
        options: options.map((id) => ({
          tileId: id,
          label: from.branchLabels?.[id] ?? s.map.tiles[id].label ?? null,
          direction: directionOf(s.map, from.id, id),
          distanceToGoal: s.map.distanceToGoal[id],
          type: s.map.tiles[id].type,
        })),
      };
      emit(ctx, 'BRANCH_CHOICE_REQUIRED', { ...mv.pending, remaining: mv.remaining });
      return MOVE_STATUS.AWAIT_INPUT;
    }
    mv.chosenNext = null;

    // BEFORE_STEP: 통과 불가 타일 / 회피 대상 타일 타입
    const target = s.map.tiles[nextId];
    const stopTypes = collectDiceModifiers(s, u, 'MOVE').filter((m) => m.kind === 'stopBefore').flatMap((m) => m.tileTypes ?? []);
    if (target.blocked || stopTypes.includes(target.type)) {
      emit(ctx, 'STEP_BLOCKED', { unitId: u.id, tileId: nextId });
      return arrive(ctx, mv, 'BLOCKED');
    }

    // 1칸 이동
    const fromId = u.currentTileId;
    placeUnit(ctx, u, nextId);
    mv.remaining--;
    mv.steps++;
    mv.path.push(nextId);
    if (mv.visitedTileIds.includes(nextId)) emit(ctx, 'LOOP_DETECTED', { unitId: u.id, tileId: nextId, steps: mv.steps });
    else mv.visitedTileIds.push(nextId);
    emit(ctx, 'UNIT_STEP', { unitId: u.id, from: fromId, to: nextId, remaining: mv.remaining, step: mv.steps });

    // 통과 피해(passDamage): 착지하지 않고 지나갈 때만. 통과로는 쓰러지지 않는다(최소 HP 1).
    const passDmg = s.map.tiles[nextId]?.passDamage ?? 0;
    if (passDmg > 0 && mv.remaining > 0 && u.hp > 1) {
      changeHpTx(ctx, u.id, -Math.min(passDmg, u.hp - 1), { source: 'PASS_HAZARD' });
    }

    // GOAL: 남은 이동력과 무관하게 즉시 종료
    if (isGoal(s.map, nextId) && touchGoalTx(ctx, u.id)) {
      mv.goal = true;
      mv.haltReason = 'GOAL';
      arrive(ctx, mv, 'GOAL');
      return MOVE_STATUS.GOAL;
    }

    // ON_PASS_THROUGH: 이동 도중 적 유닛 (사망자 제외)
    if (mv.remaining > 0 && s.rules.move?.passEncounter) {
      const evade = collectDiceModifiers(s, u, 'MOVE').some((m) => m.kind === 'evade');
      const targets = getUnitsOnTile(s, nextId, { excludeOwnerId: u.ownerId }).map((x) => x.id);
      if (targets.length && !evade) {
        mv.pending = { kind: 'PASS_ENCOUNTER', unitId: u.id, tileId: nextId, targets };
        emit(ctx, 'PASS_ENCOUNTER_AVAILABLE', { ...mv.pending, remaining: mv.remaining });
        return MOVE_STATUS.AWAIT_INPUT;
      }
    }
  }
}

/** 분기 선택. tileId 가 null/undefined 면 기본 경로(next[0]) 폴백. 후보 밖이면 { error } */
export function chooseBranchTx(ctx, tileId) {
  const mv = ctx.s.turnCtx.move;
  if (mv?.pending?.kind !== 'BRANCH_CHOICE') return { error: 'NO_BRANCH_PENDING' };
  const ids = mv.pending.options.map((o) => o.tileId);
  let chosen = tileId;
  if (chosen == null) {
    chosen = ids[0];
    emit(ctx, 'BRANCH_FALLBACK', { unitId: mv.unitId, chosen });
  } else if (!ids.includes(chosen)) {
    return { error: 'INVALID_BRANCH_OPTION' };
  }
  emit(ctx, 'BRANCH_CHOSEN', { unitId: mv.unitId, fromTileId: mv.pending.fromTileId, tileId: chosen });
  mv.pending = null;
  mv.chosenNext = chosen;
  return {};
}

/** 지나치기 조우 결정. 대상이 이미 쓰러졌으면 다른 생존 대상으로, 없으면 자동 패스 */
export function resolvePassEncounterTx(ctx, { engage = false, targetId = null } = {}) {
  const s = ctx.s;
  const mv = s.turnCtx.move;
  if (mv?.pending?.kind !== 'PASS_ENCOUNTER') return { error: 'NO_ENCOUNTER_PENDING' };
  const alive = mv.pending.targets.filter((id) => isAlive(s.units[id]));
  mv.pending = null;
  if (engage && alive.length) {
    const t = alive.includes(targetId) ? targetId : alive[0];
    if (targetId != null && t !== targetId) emit(ctx, 'TARGET_FALLBACK', { requested: targetId, chosen: t });
    mv.encounterTargetId = t;
    emit(ctx, 'PASS_ENCOUNTER_ENGAGED', { unitId: mv.unitId, targetId: t });
    arrive(ctx, mv, 'ENCOUNTER');
  } else {
    emit(ctx, 'PASS_ENCOUNTER_SKIPPED', { unitId: mv.unitId, auto: engage && !alive.length });
  }
  return {};
}

/** 후퇴: moveHistory 를 거슬러 가고, 기록이 없으면 역방향 연결(prev[0]) 사용 */
export function pushBackTx(ctx, unitId, steps, { source = null } = {}) {
  const s = ctx.s;
  const u = s.units[unitId];
  if (!isAlive(u)) return { moved: 0 };
  const from = u.currentTileId;
  let moved = 0;
  for (let i = 0; i < steps; i++) {
    let prev = u.moveHistory.pop();
    if (prev == null || !s.map.tiles[prev]) prev = s.map.prev[u.currentTileId]?.[0];
    if (prev == null) break;
    u.currentTileId = prev;
    moved++;
  }
  emit(ctx, 'UNIT_PUSHED', { unitId, from, to: u.currentTileId, steps: moved, requested: steps, source });
  return { moved };
}

/** 정방향 강제 전진(카드 등): GOAL 방향 최단 경로를 따름, 분기 입력 없이 진행. GOAL 통과 시 즉시 판정 */
export function advanceStepsTx(ctx, unitId, steps, { source = null } = {}) {
  const s = ctx.s;
  const u = s.units[unitId];
  if (!isAlive(u)) return { moved: 0, goal: false };
  const from = u.currentTileId;
  let moved = 0;
  let goal = false;
  for (let i = 0; i < steps; i++) {
    const n = nextStepTowardGoal(s.map, u.currentTileId);
    if (n == null) break;
    placeUnit(ctx, u, n);
    moved++;
    if (isGoal(s.map, n)) { goal = true; break; }
  }
  emit(ctx, 'UNIT_ADVANCED', { unitId, from, to: u.currentTileId, steps: moved, source });
  if (goal) touchGoalTx(ctx, unitId);
  return { moved, goal };
}

export function warpTx(ctx, unitId, tileId, { source = null } = {}) {
  const s = ctx.s;
  const u = s.units[unitId];
  if (!isAlive(u) || !s.map.tiles[tileId]) {
    emit(ctx, 'EFFECT_WARNING', { reason: 'INVALID_WARP', unitId, tileId });
    return { goal: false };
  }
  const from = u.currentTileId;
  placeUnit(ctx, u, tileId);
  emit(ctx, 'UNIT_WARPED', { unitId, from, to: tileId, source });
  const goal = isGoal(s.map, tileId) && touchGoalTx(ctx, unitId);
  return { goal };
}

// ───────────── 순수 래퍼 (테스트/툴링용): (state, ...) -> { state, events, value } ─────────────
export const startMove = (state, unitId, movePoints) =>
  runTx(state, (ctx) => { beginMoveTx(ctx, unitId, movePoints); return continueMoveTx(ctx); });
export const chooseBranch = (state, tileId) =>
  runTx(state, (ctx) => { const r = chooseBranchTx(ctx, tileId); return r.error ?? continueMoveTx(ctx); });
export const resolvePassEncounter = (state, decision) =>
  runTx(state, (ctx) => { const r = resolvePassEncounterTx(ctx, decision); return r.error ?? continueMoveTx(ctx); });
export const pushBack = (state, unitId, steps) => runTx(state, (ctx) => pushBackTx(ctx, unitId, steps));
export const warp = (state, unitId, tileId) => runTx(state, (ctx) => warpTx(ctx, unitId, tileId));

export { TILE };
