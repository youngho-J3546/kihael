// 카드/어빌리티 사용 검증 + 선언형 효과(DSL) 실행기 + HP/버프 수명/덱 관리 + 타일 이벤트.
//
// 효과 스크립트 규격: effects[] = [{ op: "OP_NAME", params: { ... } }, ...]  (순차 실행)
// 미지원 op / 잘못된 params 는 throw 대신 EFFECT_WARNING 이벤트를 남기고 해당 항목만 스킵한다.

import { emit, getActivePlayerId, getUnit, getTile, getEnemyUnits } from './GameState.js';
import {
  isAlive, canAct, getEffectiveStats, statusEntries, firePassivesTx, refreshLeaderTx, checkPartyWipedTx, HOOK,
} from './CharacterSystem.js';
import { pushBackTx, advanceStepsTx, warpTx } from './MoveEngine.js';
import { reachableWithin, isGoal, TILE } from './MapGraph.js';

export const CATEGORIES = Object.freeze(['MOVE', 'COMBAT', 'DEBUFF', 'BUFF', 'UTILITY']);
export const TIMINGS = Object.freeze(['BEFORE_ROLL', 'ON_ROLL', 'BEFORE_STEP', 'ON_ARRIVE', 'PRE_COMBAT', 'ON_ATTACK', 'ON_DEFEND', 'MAIN_PHASE']);
export const TARGET_TYPES = Object.freeze(['SELF', 'ALLY_ONE', 'ALLY_ALL', 'ENEMY_ONE', 'ENEMY_ALL', 'TILE']);

/** 사용 창(window)별 허용 타이밍. 이동 관련 타이밍 카드는 이동 전 창에서 "예약"되어 해당 단계에 발동한다. */
export const CARD_WINDOWS = Object.freeze({
  PRE_MOVE: ['MAIN_PHASE', 'BEFORE_ROLL', 'ON_ROLL', 'BEFORE_STEP', 'ON_ARRIVE'],
  COMBAT_ATTACKER: ['PRE_COMBAT', 'ON_ATTACK'],
  COMBAT_DEFENDER: ['PRE_COMBAT', 'ON_DEFEND'],
});

class ParamError extends Error {}
function num(params, key, { required = false, integer = true, min = -Infinity, max = Infinity, def } = {}) {
  const v = params?.[key];
  if (v == null) {
    if (required) throw new ParamError(`params.${key} 필수`);
    return def;
  }
  if (typeof v !== 'number' || !Number.isFinite(v) || (integer && !Number.isInteger(v)) || v < min || v > max) {
    throw new ParamError(`params.${key}=${JSON.stringify(v)} 잘못된 값`);
  }
  return v;
}
const diceChannel = (params, timing) => {
  const d = params?.dice ?? (timing === 'ON_ATTACK' || timing === 'ON_ATTACK_ROLL' ? 'ATTACK'
    : timing === 'ON_DEFEND' || timing === 'ON_DEFEND_ROLL' ? 'DEFENSE' : 'MOVE');
  if (!['MOVE', 'ATTACK', 'DEFENSE'].includes(d)) throw new ParamError(`params.dice=${d} 잘못된 값`);
  return d;
};

// ───────────────────────── HP / 상태 ─────────────────────────
/** HP 증감. 피해는 보호막이 먼저 흡수. 사망 시 이탈 처리 + ON_DEFEAT/ON_KILL + PARTY_WIPED. 실제 변화량 반환 */
export function changeHpTx(ctx, unitId, delta, { source = null, sourceUnitId = null, combat = null } = {}) {
  const u = getUnit(ctx.s, unitId);
  if (!isAlive(u) || !delta) return 0;
  const maxHp = getEffectiveStats(ctx.s, u).maxHp;
  let d = Math.trunc(delta);
  if (d < 0) {
    for (const b of u.buffs) {
      const def = ctx.s.rules.statusEffects?.[b.id];
      if (!(b.absorb ?? def?.absorb) || !(b.amount > 0) || d >= 0) continue;
      const absorbed = Math.min(b.amount, -d);
      b.amount -= absorbed;
      d += absorbed;
      emit(ctx, 'SHIELD_ABSORBED', { unitId, absorbed, remaining: b.amount });
    }
    u.buffs = u.buffs.filter((b) => !((b.absorb ?? ctx.s.rules.statusEffects?.[b.id]?.absorb) && b.amount <= 0));
  }
  const before = u.hp;
  u.hp = Math.max(0, Math.min(maxHp, u.hp + d));
  const diff = u.hp - before;
  if (diff < 0) emit(ctx, 'UNIT_DAMAGED', { unitId, amount: -diff, hp: u.hp, maxHp, source, sourceUnitId });
  if (diff > 0) emit(ctx, 'UNIT_HEALED', { unitId, amount: diff, hp: u.hp, maxHp, source });
  if (u.hp === 0) defeatUnitTx(ctx, unitId, { sourceUnitId, source, combat });
  else if (diff < 0) firePassivesTx(ctx, HOOK.ON_TAKE_DAMAGE, [unitId], { amount: -diff, sourceUnitId, combat });
  return diff;
}

export function defeatUnitTx(ctx, unitId, { sourceUnitId = null, source = null, combat = null } = {}) {
  const u = ctx.s.units[unitId];
  u.hp = 0;
  u.alive = false;
  u.buffs = [];
  u.debuffs = [];
  u.diceMods = [];
  emit(ctx, 'UNIT_DEFEATED', { unitId, ownerId: u.ownerId, tileId: u.currentTileId, sourceUnitId, source });
  emit(ctx, 'UNIT_RETIRED', { unitId, ownerId: u.ownerId });
  firePassivesTx(ctx, HOOK.ON_DEFEAT, [unitId], { sourceUnitId, combat });
  const killer = getUnit(ctx.s, sourceUnitId);
  if (isAlive(killer) && killer.ownerId !== u.ownerId) firePassivesTx(ctx, HOOK.ON_KILL, [killer.id], { victimId: unitId, combat });
  refreshLeaderTx(ctx, u.ownerId);
  checkPartyWipedTx(ctx, u.ownerId);
}

/**
 * 버프/디버프 부여. duration: 소유자 턴 종료마다 1 감소 (자기 턴 중 부여되면 그 턴 종료 감소는 면제 = fresh).
 * expires:'COMBAT' 이면 전투 종료 시 제거.
 */
export function applyStatusTx(ctx, unitId, { id, kind, duration = 1, amount, stats, flags, expires, source = null }) {
  const u = getUnit(ctx.s, unitId);
  if (!isAlive(u)) return false;
  const def = ctx.s.rules.statusEffects?.[id];
  if (!def && !stats && !flags) throw new ParamError(`알 수 없는 상태 "${id}" (rules.statusEffects 미등록 & stats/flags 없음)`);
  const k = kind ?? def?.kind ?? 'BUFF';
  const list = k === 'DEBUFF' ? u.debuffs : u.buffs;
  const existing = list.find((e) => e.id === id);
  if (existing) {
    existing.duration = Math.max(existing.duration ?? 0, duration);
    if (amount != null) existing.amount = Math.max(existing.amount ?? 0, amount);
    emit(ctx, 'STATUS_REFRESHED', { unitId, statusId: id, kind: k, duration: existing.duration });
    return true;
  }
  const entry = { id, duration, fresh: u.ownerId === getActivePlayerId(ctx.s), source };
  if (amount != null) entry.amount = amount;
  if (stats) entry.stats = stats;
  if (flags) entry.flags = flags;
  if (expires) entry.expires = expires;
  list.push(entry);
  emit(ctx, 'STATUS_APPLIED', { unitId, statusId: id, kind: k, duration, amount, expires: expires ?? null, source });
  return true;
}

/** 턴 시작: 지속 피해(독/화상) */
export function applyTurnStartDotsTx(ctx, playerId) {
  for (const uid of ctx.s.players[playerId].unitIds) {
    const u = ctx.s.units[uid];
    if (!isAlive(u)) continue;
    for (const e of statusEntries(ctx.s, u)) {
      if (e.dot > 0 && isAlive(u)) changeHpTx(ctx, uid, -e.dot, { source: `status:${e.id}` });
    }
  }
}

/** 턴 종료: 지속 턴 감소 및 만료, TURN_END 수정자 제거 */
export function tickStatusesTx(ctx, playerId) {
  for (const uid of ctx.s.players[playerId].unitIds) {
    const u = ctx.s.units[uid];
    if (!isAlive(u)) continue;
    for (const key of ['buffs', 'debuffs']) {
      u[key] = u[key].filter((e) => {
        if (e.expires === 'COMBAT') return true;
        if (e.fresh) { e.fresh = false; return true; }
        e.duration -= 1;
        if (e.duration > 0) return true;
        emit(ctx, 'STATUS_EXPIRED', { unitId: uid, statusId: e.id });
        return false;
      });
    }
    u.diceMods = u.diceMods.filter((m) => m.expires !== 'TURN_END');
  }
}

export function clearCombatStatusesTx(ctx, unitIds) {
  for (const uid of unitIds) {
    const u = ctx.s.units[uid];
    if (!u) continue;
    for (const key of ['buffs', 'debuffs']) {
      u[key] = u[key].filter((e) => {
        if (e.expires !== 'COMBAT') return true;
        emit(ctx, 'STATUS_EXPIRED', { unitId: uid, statusId: e.id });
        return false;
      });
    }
    u.diceMods = u.diceMods.filter((m) => m.expires !== 'COMBAT');
  }
}

// ───────────────────────── 덱 / 핸드 ─────────────────────────
/** 드로우. 핸드 상한에서 멈추고, 덱이 비면 버린 더미를 셔플해 덱으로 복구 */
export function drawCardsTx(ctx, playerId, n) {
  const p = ctx.s.players[playerId];
  const limit = ctx.s.rules.handLimit;
  const drawn = [];
  for (let i = 0; i < n; i++) {
    if (p.hand.length >= limit) { emit(ctx, 'HAND_FULL', { playerId, handLimit: limit }); break; }
    if (!p.deck.length) {
      if (!p.discard.length) { emit(ctx, 'DECK_EMPTY', { playerId }); break; }
      p.deck = ctx.rng.shuffle(p.discard);
      p.discard = [];
      emit(ctx, 'DECK_RESHUFFLED', { playerId, deckSize: p.deck.length });
    }
    const c = p.deck.shift();
    p.hand.push(c);
    drawn.push(c);
  }
  if (drawn.length) emit(ctx, 'CARDS_DRAWN', { playerId, cards: drawn, handSize: p.hand.length });
  return drawn;
}

// ───────────────────────── 대상 해석 ─────────────────────────
function combatOpponentUnitId(combat, unitId) {
  if (!combat) return null;
  const a = combat.attacker.unitId;
  const d = combat.defender.kind === 'UNIT' ? combat.defender.unitId : null;
  if (unitId === a) return d;
  if (unitId === d) return a;
  return null;
}

/** 위협도: 결승점에 가까울수록 높음 (폴백 대상 선택용) */
const threat = (s, u) => -(s.map.distanceToGoal[u.currentTileId] ?? 999);

/**
 * 대상 해석 + 폴백. 요청 대상이 죽었거나 부적합하면 규칙에 따라 자동 대체.
 * @returns {{unitIds:string[], tileId:number|null, fallback:boolean}}
 */
export function resolveTargets(s, targetType, { sourceUnitId, requestedTargetId = null, requestedTileId = null, combat = null } = {}) {
  const src = getUnit(s, sourceUnitId);
  if (!src) return { unitIds: [], tileId: null, fallback: false };
  const allies = s.players[src.ownerId].unitIds.map((id) => s.units[id]).filter(isAlive);
  const enemies = getEnemyUnits(s, src.ownerId);
  const req = getUnit(s, requestedTargetId);
  switch (targetType ?? 'SELF') {
    case 'SELF':
      return { unitIds: isAlive(src) ? [src.id] : [], tileId: null, fallback: false };
    case 'ALLY_ONE': {
      if (isAlive(req) && req.ownerId === src.ownerId) return { unitIds: [req.id], tileId: null, fallback: false };
      const pick = [...allies].sort((a, b) => a.hp / a.baseStats.maxHp - b.hp / b.baseStats.maxHp)[0];
      return { unitIds: pick ? [pick.id] : [], tileId: null, fallback: requestedTargetId != null || !!pick };
    }
    case 'ALLY_ALL':
      return { unitIds: allies.map((u) => u.id), tileId: null, fallback: false };
    case 'ENEMY_ONE': {
      if (isAlive(req) && req.ownerId !== src.ownerId) return { unitIds: [req.id], tileId: null, fallback: false };
      const opp = getUnit(s, combatOpponentUnitId(combat, src.id));
      const pick = isAlive(opp) ? opp : [...enemies].sort((a, b) => threat(s, b) - threat(s, a) || a.hp - b.hp)[0];
      return { unitIds: pick ? [pick.id] : [], tileId: null, fallback: !!pick };
    }
    case 'ENEMY_ALL':
      return { unitIds: enemies.map((u) => u.id), tileId: null, fallback: false };
    case 'COMBAT_TARGET': {
      const opp = getUnit(s, combatOpponentUnitId(combat, src.id));
      return { unitIds: isAlive(opp) ? [opp.id] : [], tileId: null, fallback: false };
    }
    case 'TILE':
      return { unitIds: isAlive(src) ? [src.id] : [], tileId: requestedTileId, fallback: false };
    default:
      return { unitIds: [], tileId: null, fallback: false };
  }
}

// ───────────────────────── op 핸들러 레지스트리 ─────────────────────────
// handler(ctx, params, env) ; env = { sourceUnitId, unitIds, tileId, combat, timing, origin }
const OPS = {
  MODIFY_DICE_VALUE(ctx, params, env) {
    const channel = diceChannel(params, env.timing);
    const mods = [];
    const setValue = num(params, 'setValue', { min: 0, max: 99 });
    const multiply = num(params, 'multiply', { integer: false, min: 0, max: 10 });
    const delta = num(params, 'delta', { min: -99, max: 99 });
    const min = num(params, 'min', { min: 0, max: 99 });
    const max = num(params, 'max', { min: 0, max: 99 });
    const condition = params.condition ?? null;
    if (condition != null && !['even', 'odd'].includes(condition) && !Array.isArray(condition)) throw new ParamError('params.condition 은 even|odd|number[]');
    if (setValue != null) mods.push({ op: 'set', value: setValue });
    if (multiply != null) mods.push({ op: 'multiply', value: multiply });
    if (delta != null) mods.push({ op: 'add', value: delta });
    if (min != null || max != null) mods.push({ op: 'clamp', min, max });
    if (!mods.length) throw new ParamError('delta/setValue/multiply/min/max 중 하나 필요');
    addDiceMods(ctx, env, channel, mods.map((m) => ({ ...m, kind: 'value', condition })));
  },
  SET_DICE_WEIGHTS(ctx, params, env) {
    const channel = diceChannel(params, env.timing);
    const mode = params.mode ?? 'set';
    if (!['set', 'multiply', 'add'].includes(mode)) throw new ParamError(`params.mode=${mode}`);
    const faces = ctx.s.rules.dice.faces;
    const w = params.weights;
    const entries = Array.isArray(w) ? w.map((v, i) => [faces[i], v]) : Object.entries(w ?? {}).map(([f, v]) => [Number(f), v]);
    if (!entries.length) throw new ParamError('params.weights 필수');
    for (const [f, v] of entries) {
      if (!faces.includes(f) || typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new ParamError(`weights[${f}]=${v} 잘못된 값`);
    }
    addDiceMods(ctx, env, channel, entries.map(([face, value]) => ({ kind: 'weight', op: mode, face, value })));
  },
  TELEPORT_TO_TILE(ctx, params, env) {
    const s = ctx.s;
    const range = num(params, 'range', { min: 1, max: 99 });
    for (const uid of env.unitIds) {
      const u = s.units[uid];
      let tileId = params.tileId ?? env.tileId;
      const valid = (t) => getTile(s, t) && (params.allowGoal || !isGoal(s.map, t))
        && (range == null || reachableWithin(s.map, u.currentTileId, range).includes(t));
      if (!valid(tileId)) {
        const cands = (range == null ? Object.keys(s.map.tiles).map(Number) : reachableWithin(s.map, u.currentTileId, range)).filter(valid);
        const best = cands.sort((a, b) => (s.map.distanceToGoal[a] ?? 999) - (s.map.distanceToGoal[b] ?? 999) || a - b)[0];
        if (best == null) throw new ParamError('유효한 순간이동 타일 없음');
        emit(ctx, 'TARGET_FALLBACK', { kind: 'TILE', requested: tileId ?? null, chosen: best });
        tileId = best;
      }
      warpTx(ctx, uid, tileId, { source: env.origin });
    }
  },
  PUSH_STEPS(ctx, params, env) {
    const steps = num(params, 'steps', { required: true, min: -20, max: 20 });
    for (const uid of env.unitIds) {
      if (steps < 0) pushBackTx(ctx, uid, -steps, { source: env.origin });
      else if (steps > 0) advanceStepsTx(ctx, uid, steps, { source: env.origin });
    }
  },
  MODIFY_HP(ctx, params, env) {
    const delta = num(params, 'delta', { required: true, min: -99, max: 99 });
    for (const uid of env.unitIds) {
      changeHpTx(ctx, uid, delta, { source: env.origin, sourceUnitId: env.sourceUnitId, combat: env.combat });
    }
  },
  APPLY_BUFF(ctx, params, env) { applyStatusOp(ctx, params, env, 'BUFF'); },
  APPLY_DEBUFF(ctx, params, env) { applyStatusOp(ctx, params, env, 'DEBUFF'); },
  DRAW_CARDS(ctx, params, env) {
    const count = num(params, 'count', { required: true, min: 1, max: 10 });
    drawCardsTx(ctx, ctx.s.units[env.sourceUnitId].ownerId, count);
  },
  DISCARD_RANDOM_ENEMY_CARD(ctx, params, env) {
    const count = num(params, 'count', { def: 1, min: 1, max: 10 });
    const from = params.from ?? 'HAND';
    if (!['HAND', 'DECK'].includes(from)) throw new ParamError(`params.from=${from}`);
    const me = ctx.s.units[env.sourceUnitId].ownerId;
    const owners = [...new Set(env.unitIds.map((id) => ctx.s.units[id].ownerId))].filter((pid) => pid !== me);
    for (const pid of owners) {
      const p = ctx.s.players[pid];
      const pile = from === 'HAND' ? p.hand : p.deck;
      for (let i = 0; i < count && pile.length; i++) {
        const [card] = pile.splice(ctx.rng.nextInt(0, pile.length - 1), 1);
        p.discard.push(card);
        emit(ctx, 'CARD_DISCARDED', { playerId: pid, cardId: card, from, by: me });
      }
    }
  },
  ADD_COMBAT_TRIGGER(ctx, params, env) {
    if (!env.combat) throw new ParamError('전투 중에만 사용 가능');
    if (!['DEFENSE_BROKEN', 'DEFEATED'].includes(params.on)) throw new ParamError(`params.on=${params.on}`);
    if (!Array.isArray(params.effects)) throw new ParamError('params.effects 배열 필수');
    ctx.s.turnCtx.combat.triggers.push({ on: params.on, ownerUnitId: env.sourceUnitId, effects: params.effects, origin: env.origin });
    emit(ctx, 'COMBAT_TRIGGER_ADDED', { on: params.on, ownerUnitId: env.sourceUnitId });
  },
  CLEANSE(ctx, params, env) {
    const kind = params.kind ?? 'DEBUFF';
    for (const uid of env.unitIds) {
      const u = ctx.s.units[uid];
      const key = kind === 'BUFF' ? 'buffs' : 'debuffs';
      for (const e of u[key]) emit(ctx, 'STATUS_EXPIRED', { unitId: uid, statusId: e.id, cleansed: true });
      u[key] = [];
    }
  },
};

function applyStatusOp(ctx, params, env, kind) {
  if (typeof params?.id !== 'string') throw new ParamError('params.id(string) 필수');
  const duration = num(params, 'duration', { def: 1, min: 0, max: 20 });
  const amount = num(params, 'amount', { min: 0, max: 99 });
  const expires = params.expires ?? (duration === 0 ? 'COMBAT' : undefined);
  for (const uid of env.unitIds) {
    applyStatusTx(ctx, uid, { id: params.id, kind, duration: Math.max(1, duration), amount, stats: params.stats, flags: params.flags, expires, source: env.origin });
  }
}

/** MOVE 수정자는 다음 이동 굴림에서 소모(ROLL), ATTACK/DEFENSE 는 진행 중 전투에 즉시, 아니면 다음 전투까지(COMBAT) */
function addDiceMods(ctx, env, channel, mods) {
  const combat = ctx.s.turnCtx.combat;
  for (const uid of env.unitIds) {
    for (const m of mods) {
      const mod = { ...m, channel, source: env.origin };
      if (channel !== 'MOVE' && combat && combat.mods[uid]) combat.mods[uid].push(mod);
      else ctx.s.units[uid].diceMods.push({ ...mod, expires: channel === 'MOVE' ? 'ROLL' : 'COMBAT' });
    }
    emit(ctx, 'DICE_MODIFIER_ADDED', { unitId: uid, channel, mods: mods.map((m) => ({ ...m })), source: env.origin });
  }
}

export function registerEffectOp(name, handler) {
  OPS[name] = handler;
}
export const SUPPORTED_OPS = () => Object.keys(OPS);

/** 선언형 효과 배열 순차 실행. 대상은 info.targetType 로 한 번 해석하고, effect.target 으로 항목별 덮어쓰기 가능 */
export function executeEffectsTx(ctx, effects, info) {
  const base = resolveTargets(ctx.s, info.targetType, info);
  if (base.fallback && info.requestedTargetId != null) {
    emit(ctx, 'TARGET_FALLBACK', { requested: info.requestedTargetId, chosen: base.unitIds[0] ?? null, origin: info.origin });
  }
  const results = [];
  for (const [i, eff] of (Array.isArray(effects) ? effects : []).entries()) {
    const handler = eff && typeof eff.op === 'string' ? OPS[eff.op] : null;
    if (!handler) {
      emit(ctx, 'EFFECT_WARNING', { reason: 'UNSUPPORTED_OP', op: eff?.op ?? null, index: i, origin: info.origin });
      results.push({ op: eff?.op, ok: false });
      continue;
    }
    const tgt = eff.target ? resolveTargets(ctx.s, eff.target, info) : base;
    const unitIds = tgt.unitIds.filter((id) => isAlive(ctx.s.units[id]));
    if (!unitIds.length && eff.op !== 'DRAW_CARDS') {
      emit(ctx, 'EFFECT_SKIPPED', { reason: 'NO_VALID_TARGET', op: eff.op, index: i, origin: info.origin });
      results.push({ op: eff.op, ok: false });
      continue;
    }
    try {
      handler(ctx, eff.params ?? {}, { ...info, unitIds, tileId: tgt.tileId, combat: info.combat ?? ctx.s.turnCtx.combat });
      emit(ctx, 'EFFECT_RESOLVED', { op: eff.op, index: i, targets: unitIds, origin: info.origin });
      results.push({ op: eff.op, ok: true });
    } catch (err) {
      if (!(err instanceof ParamError)) throw err;
      emit(ctx, 'EFFECT_WARNING', { reason: 'INVALID_PARAMS', op: eff.op, index: i, message: err.message, origin: info.origin });
      results.push({ op: eff.op, ok: false });
    }
  }
  return results;
}

// ───────────────────────── 카드 사용 ─────────────────────────
/** @returns {{ok:true}|{ok:false, reason:string}} */
export function canUseCard(s, playerId, cardId, window, { userUnitId, requestedTargetId = null, combat = null } = {}) {
  const p = s.players[playerId];
  if (!p) return { ok: false, reason: 'UNKNOWN_PLAYER' };
  if (!p.hand.includes(cardId)) return { ok: false, reason: 'CARD_NOT_IN_HAND' };
  const def = s.defs.abilities[cardId];
  if (!def) return { ok: false, reason: 'UNKNOWN_CARD' };
  if (!(CARD_WINDOWS[window] ?? []).includes(def.timing)) return { ok: false, reason: 'WRONG_TIMING' };
  if ((def.cost ?? 0) > p.energy) return { ok: false, reason: 'NOT_ENOUGH_ENERGY' };
  const user = getUnit(s, userUnitId);
  if (!canAct(s, user) || user.ownerId !== playerId) return { ok: false, reason: 'USER_CANNOT_ACT' };
  if (window === 'PRE_MOVE' && s.turnCtx.cardsUsed >= s.rules.maxCardsPerTurn) return { ok: false, reason: 'CARD_LIMIT' };
  if (window !== 'PRE_MOVE' && combat) {
    const used = combat.cardsUsed?.[playerId] ?? 0;
    if (used >= (s.rules.combat.maxCardsPerSide ?? 1)) return { ok: false, reason: 'CARD_LIMIT' };
  }
  const t = resolveTargets(s, def.targetType, { sourceUnitId: userUnitId, requestedTargetId, combat });
  if (def.targetType !== 'TILE' && !t.unitIds.length) return { ok: false, reason: 'NO_VALID_TARGET' };
  return { ok: true };
}

export function getPlayableCards(s, playerId, window, opts) {
  const seen = new Set();
  return (s.players[playerId]?.hand ?? []).filter((c) => {
    if (seen.has(c)) return false;
    seen.add(c);
    return canUseCard(s, playerId, c, window, opts).ok;
  });
}

/** 카드 사용: 검증 → 에너지 차감 → 버린 더미 → CARD_USED → effects 실행. 실패 시 {error} (상태 변경 없음 보장은 호출자 트랜잭션 폐기) */
export function useCardTx(ctx, playerId, { cardId, targetId = null, tileId = null }, window, { userUnitId, combat = null }) {
  const check = canUseCard(ctx.s, playerId, cardId, window, { userUnitId, requestedTargetId: targetId, combat });
  if (!check.ok) return { error: check.reason };
  const p = ctx.s.players[playerId];
  const def = ctx.s.defs.abilities[cardId];
  p.hand.splice(p.hand.indexOf(cardId), 1);
  p.discard.push(cardId);
  p.energy -= def.cost ?? 0;
  if (window === 'PRE_MOVE') ctx.s.turnCtx.cardsUsed++;
  if (combat) combat.cardsUsed[playerId] = (combat.cardsUsed[playerId] ?? 0) + 1;
  emit(ctx, 'CARD_USED', { playerId, cardId, userUnitId, targetId, tileId, energy: p.energy });
  executeEffectsTx(ctx, def.effects, {
    sourceUnitId: userUnitId, targetType: def.targetType, requestedTargetId: targetId, requestedTileId: tileId,
    combat, timing: def.timing, origin: `card:${cardId}`,
  });
  return {};
}

// ───────────────────────── 타일 이벤트 ─────────────────────────
/** 도착 타일 효과 실행. 전투가 필요하면 { combat: { kind:'MONSTER', monsterId } } 반환 */
export function resolveTileEventTx(ctx, unitId) {
  const s = ctx.s;
  const u = s.units[unitId];
  const tile = getTile(s, u.currentTileId);
  const dflt = s.rules.tileDefaults ?? {};
  const out = { combat: null };
  emit(ctx, 'TILE_EVENT', { unitId, tileId: tile.id, tileType: tile.type });
  const opt = { source: `tile:${tile.id}` };
  switch (tile.type) {
    case TILE.HEAL:
      changeHpTx(ctx, unitId, tile.value ?? dflt.HEAL ?? 0, opt);
      break;
    case TILE.DAMAGE:
      changeHpTx(ctx, unitId, -(tile.value ?? dflt.DAMAGE ?? 0), opt);
      break;
    case TILE.TRAP: {
      const trap = s.map.traps[tile.trap_id] ?? { damage: tile.value ?? dflt.DAMAGE ?? 0 };
      emit(ctx, 'TRAP_TRIGGERED', { unitId, tileId: tile.id, trapId: tile.trap_id ?? null });
      if (trap.damage) changeHpTx(ctx, unitId, -trap.damage, opt);
      if (trap.status && isAlive(u)) {
        try { applyStatusTx(ctx, unitId, { id: trap.status, duration: trap.duration ?? 1, source: opt.source }); }
        catch (e) { emit(ctx, 'EFFECT_WARNING', { reason: 'INVALID_TRAP_STATUS', message: e.message }); }
      }
      break;
    }
    case TILE.CARD_DRAW:
      drawCardsTx(ctx, u.ownerId, tile.value ?? dflt.CARD_DRAW ?? 1);
      break;
    case TILE.MONSTER:
      if (s.defs.monsters[tile.enemy_id]) out.combat = { kind: 'MONSTER', monsterId: tile.enemy_id };
      else emit(ctx, 'EFFECT_WARNING', { reason: 'UNKNOWN_MONSTER', enemyId: tile.enemy_id });
      break;
    case TILE.WARP:
      warpTx(ctx, unitId, tile.value, opt);
      break;
    case TILE.PUSH:
      pushBackTx(ctx, unitId, tile.value ?? dflt.PUSH ?? 1, opt);
      break;
    default:
      break;
  }
  return out;
}
