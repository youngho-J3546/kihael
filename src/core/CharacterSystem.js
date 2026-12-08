// 캐릭터 런타임 모델, 스탯 계산기, 버프/디버프 조회, 패시브 훅 디스패처, 파티 편성 검증/리더 갱신.

import { emit } from './GameState.js';
import { executeEffectsTx } from './EffectResolver.js';
import { matchesCondition } from './DiceSystem.js';

export const HOOK = Object.freeze({
  ON_MATCH_START: 'ON_MATCH_START',
  ON_TURN_START: 'ON_TURN_START',
  ON_TURN_END: 'ON_TURN_END',
  ON_BEFORE_DICE_ROLL: 'ON_BEFORE_DICE_ROLL',
  ON_AFTER_MOVE: 'ON_AFTER_MOVE',
  ON_COMBAT_START: 'ON_COMBAT_START',
  ON_ATTACK_ROLL: 'ON_ATTACK_ROLL',
  ON_DEFEND_ROLL: 'ON_DEFEND_ROLL',
  ON_DEAL_DAMAGE: 'ON_DEAL_DAMAGE',
  ON_TAKE_DAMAGE: 'ON_TAKE_DAMAGE',
  ON_KILL: 'ON_KILL',
  ON_DEFEAT: 'ON_DEFEAT',
});
export const HOOKS = Object.freeze(Object.values(HOOK));
export const STAT_KEYS = Object.freeze(['maxHp', 'atk', 'def', 'spd', 'critRate', 'critDmg']);
const INT_STATS = new Set(['maxHp', 'atk', 'def', 'spd']);
const MAX_HOOK_DEPTH = 4;

export const isAlive = (u) => !!u && u.alive && u.hp > 0;

export function createUnit({ id, ownerId, slot, def, startTileId }) {
  return {
    id,
    ownerId,
    slot,
    charId: def.id,
    name: def.name,
    element: def.element ?? 'NEUTRAL',
    baseStats: { ...def.stats },
    hp: def.stats.maxHp,
    currentTileId: startTileId,
    alive: true,
    buffs: [],
    debuffs: [],
    passiveIds: def.passiveId ? [def.passiveId] : [],
    diceMods: [],
    moveHistory: [],
    hookUsage: {},
  };
}

// ───────────────────────── 파티 편성 ─────────────────────────
/** @returns {{ok:boolean, errors:{code,message}[], cost:number}} */
export function validateParty(rules, charDefs, party) {
  const cfg = rules.party ?? {};
  const errors = [];
  const members = party?.members ?? [];
  const min = cfg.minSize ?? 1;
  const max = cfg.maxSize ?? 4;
  if (members.length < min || members.length > max) {
    errors.push({ code: 'PARTY_SIZE', message: `파티 인원은 ${min}~${max}명 (현재 ${members.length})` });
  }
  const unknown = members.filter((c) => !charDefs[c]);
  for (const c of unknown) errors.push({ code: 'UNKNOWN_CHARACTER', message: `알 수 없는 캐릭터 ${c}` });
  if (!cfg.allowDuplicateChars && new Set(members).size !== members.length) {
    errors.push({ code: 'DUPLICATE_CHARACTER', message: '중복 캐릭터 편성 불가' });
  }
  const cost = members.reduce((a, c) => a + (charDefs[c]?.cost ?? 0), 0);
  if (cfg.maxPartyCost != null && cost > cfg.maxPartyCost) {
    errors.push({ code: 'PARTY_COST_EXCEEDED', message: `파티 코스트 ${cost} > 상한 ${cfg.maxPartyCost}` });
  }
  const li = party?.leaderIndex ?? 0;
  if (!Number.isInteger(li) || li < 0 || li >= Math.max(1, members.length)) {
    errors.push({ code: 'INVALID_LEADER', message: `leaderIndex ${li} 범위 밖` });
  }
  return { ok: errors.length === 0, errors, cost };
}

/** 리더: 지정 리더가 살아있으면 리더, 아니면 슬롯 순 첫 생존자 */
export function getLeader(s, playerId) {
  const p = s.players[playerId];
  if (!p) return null;
  const leader = s.units[p.leaderId];
  if (isAlive(leader)) return leader;
  return p.unitIds.map((id) => s.units[id]).find(isAlive) ?? null;
}

export function refreshLeaderTx(ctx, playerId) {
  const p = ctx.s.players[playerId];
  if (isAlive(ctx.s.units[p.leaderId])) return;
  const next = getLeader(ctx.s, playerId);
  if (next && next.id !== p.leaderId) {
    const from = p.leaderId;
    p.leaderId = next.id;
    emit(ctx, 'LEADER_CHANGED', { playerId, from, to: next.id });
  }
}

export function checkPartyWipedTx(ctx, playerId) {
  const p = ctx.s.players[playerId];
  if (p.wiped) return true;
  if (p.unitIds.some((id) => isAlive(ctx.s.units[id]))) return false;
  p.wiped = true;
  emit(ctx, 'PARTY_WIPED', { playerId });
  return true;
}

// ───────────────────────── 버프/디버프 · 스탯 ─────────────────────────
/** 레지스트리 정의(rules.statusEffects)와 인스턴스 값을 병합한 상태 항목 목록 */
export function statusEntries(s, unit) {
  const reg = s.rules.statusEffects ?? {};
  return [...unit.buffs, ...unit.debuffs].map((e) => ({ ...(reg[e.id] ?? {}), ...e, flags: { ...(reg[e.id]?.flags ?? {}), ...(e.flags ?? {}) } }));
}

export const hasStatus = (unit, id) => unit.buffs.some((b) => b.id === id) || unit.debuffs.some((d) => d.id === id);
export const hasFlag = (s, unit, flag) => statusEntries(s, unit).some((e) => e.flags?.[flag]);
export const canAct = (s, u) => isAlive(u) && !hasFlag(s, u, 'blocksAction');
export const canMove = (s, u) => canAct(s, u) && !hasFlag(s, u, 'blocksMove');

/** 최종 스탯 = (기본 + Σflat) × (1 + Σpct). hp 는 [0, maxHp] 클램프 */
export function getEffectiveStats(s, unit) {
  const flat = {};
  const pct = {};
  for (const e of statusEntries(s, unit)) {
    for (const [k, m] of Object.entries(e.stats ?? {})) {
      flat[k] = (flat[k] ?? 0) + (m.flat ?? 0);
      pct[k] = (pct[k] ?? 0) + (m.pct ?? 0);
    }
  }
  const out = {};
  for (const k of STAT_KEYS) {
    let v = ((unit.baseStats[k] ?? 0) + (flat[k] ?? 0)) * (1 + (pct[k] ?? 0));
    if (INT_STATS.has(k)) v = Math.round(v);
    out[k] = v;
  }
  out.maxHp = Math.max(1, out.maxHp);
  out.atk = Math.max(0, out.atk);
  out.def = Math.max(0, out.def);
  out.spd = Math.max(0, out.spd);
  out.critRate = Math.min(1, Math.max(0, out.critRate));
  out.critDmg = Math.max(1, out.critDmg);
  out.hp = Math.min(out.maxHp, Math.max(0, unit.hp));
  out.element = unit.element;
  return out;
}

/** 채널(MOVE/ATTACK/DEFENSE) 주사위 수정자 수집: 유닛 임시 수정자 + 상태 레지스트리 + 지형 */
export function collectDiceModifiers(s, unit, channel) {
  const out = [];
  for (const m of unit.diceMods) if ((m.channel ?? 'MOVE') === channel) out.push(m);
  for (const e of statusEntries(s, unit)) {
    for (const m of e.modifiers ?? []) if ((m.channel ?? 'MOVE') === channel) out.push({ ...m, source: `status:${e.id}` });
  }
  if (channel === 'MOVE') {
    for (const m of s.map.tiles[unit.currentTileId]?.modifiers ?? []) out.push({ ...m, source: `tile:${unit.currentTileId}` });
  }
  return out;
}

// ───────────────────────── 패시브 훅 디스패처 ─────────────────────────
/** 훅 발동 순서: 활성 플레이어부터 턴 순서대로 → 파티 내에서는 리더 먼저, 이후 슬롯 순 */
export function orderUnitsForHook(s, unitIds) {
  const n = s.playerOrder.length;
  const rank = (pid) => (s.playerOrder.indexOf(pid) - s.activePlayerIndex + n) % n;
  return [...unitIds].sort((a, b) => {
    const ua = s.units[a];
    const ub = s.units[b];
    const r = rank(ua.ownerId) - rank(ub.ownerId);
    if (r) return r;
    const la = s.players[ua.ownerId].leaderId === a ? -1 : ua.slot;
    const lb = s.players[ub.ownerId].leaderId === b ? -1 : ub.slot;
    return la - lb;
  });
}

export function checkPassiveCondition(cond, s, unit, payload = {}) {
  if (!cond) return true;
  const ratio = unit.hp / getEffectiveStats(s, unit).maxHp;
  if (cond.hpBelowPct != null && !(ratio < cond.hpBelowPct)) return false;
  if (cond.hpAbovePct != null && !(ratio > cond.hpAbovePct)) return false;
  if (cond.defenseBroken != null && !!payload.defenseBroken !== cond.defenseBroken) return false;
  if (cond.crit != null && !!payload.crit !== cond.crit) return false;
  if (cond.stepsAtLeast != null && !((payload.steps ?? 0) >= cond.stepsAtLeast)) return false;
  if (cond.diceParity != null && !matchesCondition(cond.diceParity, payload.raw ?? 0)) return false;
  return true;
}

/**
 * 훅에 해당하는 패시브를 결정론적 순서로 실행.
 * @param {string[]} unitIds 훅 대상 유닛 (예: ON_TAKE_DAMAGE 는 피해자 1명)
 * @returns {string[]} 발동된 "unitId:passiveId" 목록
 */
export function firePassivesTx(ctx, hook, unitIds, payload = {}) {
  const s = ctx.s;
  const fired = [];
  if (ctx.hookDepth >= MAX_HOOK_DEPTH) {
    emit(ctx, 'EFFECT_WARNING', { reason: 'HOOK_DEPTH_LIMIT', hook });
    return fired;
  }
  ctx.hookDepth++;
  try {
    for (const uid of orderUnitsForHook(s, unitIds.filter((id) => s.units[id]))) {
      const u = s.units[uid];
      if (!isAlive(u) && hook !== HOOK.ON_DEFEAT) continue;
      for (const pid of u.passiveIds) {
        const p = s.defs.passives[pid];
        if (!p || p.hook !== hook) continue;
        if (p.leaderOnly && getLeader(s, u.ownerId)?.id !== uid) continue;
        if (!checkPassiveCondition(p.condition, s, u, payload)) continue;
        const usageKey = `${s.turn}:${s.activePlayerIndex}`;
        if (p.oncePerTurn && u.hookUsage[pid] === usageKey) continue;
        u.hookUsage[pid] = usageKey;
        emit(ctx, 'PASSIVE_TRIGGERED', { unitId: uid, passiveId: pid, hook });
        fired.push(`${uid}:${pid}`);
        executeEffectsTx(ctx, p.effects, {
          sourceUnitId: uid,
          targetType: p.targetType ?? 'SELF',
          combat: payload.combat ?? null,
          timing: hook,
          origin: `passive:${pid}`,
        });
      }
    }
  } finally {
    ctx.hookDepth--;
  }
  return fired;
}
