// 주사위 전투 엔진.
//
// 페이즈: COMBAT_START -> PRE_COMBAT_CARD(카드 창: 공격측→방어측) -> DICE_ROLL_PHASE -> DAMAGE_CALC
//         -> POST_COMBAT -> [COUNTER_ATTACK: 방어자 생존 + 반격 보유 시 역할 바꿔 1회] -> COMBAT_END
//
// 공식:
//   공격 파워 = 기본 ATK + 공격 주사위 + 보정(버프 flat/pct 로 인한 ATK 증감)
//   방어 파워 = 기본 DEF + 방어 주사위 + 보정
//   diff      = 공격 파워 - 방어 파워
//   피해      = max(0, round(diff × 속성배율 × 크리티컬배율 × 피격배율))
//   diff > 0 이고 minDamageOnBreak > 0 이면 피해 = max(피해, minDamageOnBreak)
//   피해 > 0 이면 DEFENSE_BROKEN

import { emit, getUnit, runTx } from './GameState.js';
import {
  isAlive, getEffectiveStats, statusEntries, hasFlag, collectDiceModifiers, firePassivesTx, HOOK,
} from './CharacterSystem.js';
import {
  changeHpTx, drawCardsTx, executeEffectsTx, clearCombatStatusesTx, useCardTx, getPlayableCards,
} from './EffectResolver.js';
import { rollDice, normalizeWeights } from './DiceSystem.js';

export const COMBAT_PHASE = Object.freeze({
  COMBAT_START: 'COMBAT_START',
  PRE_COMBAT_CARD: 'PRE_COMBAT_CARD',
  DICE_ROLL_PHASE: 'DICE_ROLL_PHASE',
  DAMAGE_CALC: 'DAMAGE_CALC',
  POST_COMBAT: 'POST_COMBAT',
  COUNTER_ATTACK: 'COUNTER_ATTACK',
  COMBAT_END: 'COMBAT_END',
});

// ───────────────────────── 순수 계산 ─────────────────────────
export function elementMultiplier(rules, atkEl, defEl) {
  const e = rules.elements ?? {};
  const neutral = e.neutralMultiplier ?? 1;
  if (!atkEl || !defEl || atkEl === defEl || atkEl === 'NEUTRAL' || defEl === 'NEUTRAL') return neutral;
  if (e.advantage?.[atkEl]?.includes(defEl)) return e.advantageMultiplier ?? 1.25;
  if (e.advantage?.[defEl]?.includes(atkEl)) return e.disadvantageMultiplier ?? 0.8;
  return neutral;
}

export function computeDamage({ atkPower, defPower, elementMult = 1, critMult = 1, penaltyMult = 1, minDamageOnBreak = 0 }) {
  const diff = atkPower - defPower;
  let damage = Math.max(0, Math.round(diff * elementMult * critMult * penaltyMult));
  if (diff > 0 && minDamageOnBreak > 0) damage = Math.max(damage, minDamageOnBreak);
  return { diff, damage, defenseBroken: diff > 0 && damage > 0 };
}

/** 전투 참가자 공통 뷰 */
export function unitCombatView(s, unitId) {
  const u = s.units[unitId];
  const st = getEffectiveStats(s, u);
  const penaltyMult = statusEntries(s, u).reduce((a, e) => a * (e.damageTakenMult ?? 1), 1);
  return {
    kind: 'UNIT', key: u.id, unitId: u.id, ownerId: u.ownerId, name: u.name, element: u.element,
    hp: u.hp, maxHp: st.maxHp, baseAtk: u.baseStats.atk, baseDef: u.baseStats.def,
    atk: st.atk, def: st.def, critRate: st.critRate, critDmg: st.critDmg, penaltyMult,
  };
}

export function monsterCombatView(monsterDef, hp = monsterDef.hp) {
  return {
    kind: 'MONSTER', key: `monster:${monsterDef.id}`, monsterId: monsterDef.id, ownerId: null, name: monsterDef.name,
    element: monsterDef.element ?? 'NEUTRAL', hp, maxHp: monsterDef.hp, baseAtk: monsterDef.atk, baseDef: monsterDef.def,
    atk: monsterDef.atk, def: monsterDef.def, critRate: monsterDef.critRate ?? 0, critDmg: monsterDef.critDmg ?? 1.5, penaltyMult: 1,
  };
}

/** 균등 주사위 기준 1회 교환 기대값 (봇 평가용). A→D */
export function estimateExchange(rules, A, D) {
  const faces = rules.dice.faces;
  const crit = rules.combat.critOnFaces ?? [];
  const mult = elementMultiplier(rules, A.element, D.element);
  const p = 1 / (faces.length * faces.length);
  let expected = 0;
  let kill = 0;
  for (const a of faces) {
    for (const d of faces) {
      const pc = crit.includes(a) ? 1 : A.critRate;
      const base = { atkPower: A.atk + a, defPower: D.def + d, elementMult: mult, penaltyMult: D.penaltyMult ?? 1, minDamageOnBreak: rules.combat.minDamageOnBreak ?? 0 };
      const n = computeDamage(base).damage;
      const c = computeDamage({ ...base, critMult: A.critDmg }).damage;
      expected += p * (pc * c + (1 - pc) * n);
      kill += p * (pc * (c >= D.hp ? 1 : 0) + (1 - pc) * (n >= D.hp ? 1 : 0));
    }
  }
  return { expectedDamage: expected, killChance: kill };
}

/** A 가 D 를 공격할 때 기대 결과 (D 의 반격 포함) */
export function estimateCombat(s, A, D, { defenderCounters = null } = {}) {
  const hit = estimateExchange(s.rules, A, D);
  const counters = defenderCounters ?? (D.kind === 'MONSTER' ? !!s.rules.combat.monsterCounter : !!s.rules.combat.unitCounter);
  const back = counters ? estimateExchange(s.rules, D, A) : { expectedDamage: 0, killChance: 0 };
  const survive = 1 - hit.killChance;
  return {
    dealt: hit.expectedDamage,
    killChance: hit.killChance,
    taken: back.expectedDamage * survive,
    deathChance: back.killChance * survive,
  };
}

// ───────────────────────── 전투 진행 (ctx 수준) ─────────────────────────
const combatOf = (ctx) => ctx.s.turnCtx.combat;

function setCombatPhase(ctx, phase) {
  const c = combatOf(ctx);
  c.phase = phase;
  emit(ctx, 'COMBAT_PHASE', { combatId: c.id, combatPhase: phase });
}

function viewOf(ctx, ref) {
  const c = combatOf(ctx);
  if (ref.kind === 'UNIT') return unitCombatView(ctx.s, ref.unitId);
  return monsterCombatView(ctx.s.defs.monsters[ref.monsterId], c.monsterHp);
}
const refAlive = (ctx, ref) => (ref.kind === 'UNIT' ? isAlive(ctx.s.units[ref.unitId]) : combatOf(ctx).monsterHp > 0);
const refKey = (ref) => (ref.kind === 'UNIT' ? ref.unitId : `monster:${ref.monsterId}`);

/**
 * 전투 시작. 카드 창이 필요하면 'AWAIT_INPUT', 아니면 즉시 해결 후 'DONE'.
 * @param defenderRef { kind:'UNIT', unitId } | { kind:'MONSTER', monsterId }
 */
export function startCombatTx(ctx, attackerUnitId, defenderRef) {
  const s = ctx.s;
  const attacker = { kind: 'UNIT', unitId: attackerUnitId };
  if (!isAlive(s.units[attackerUnitId]) || (defenderRef.kind === 'UNIT' && !isAlive(s.units[defenderRef.unitId]))
    || (defenderRef.kind === 'MONSTER' && !s.defs.monsters[defenderRef.monsterId])) {
    emit(ctx, 'COMBAT_CANCELLED', { attackerUnitId, defender: defenderRef, reason: 'INVALID_PARTICIPANT' });
    return 'DONE';
  }
  const monster = defenderRef.kind === 'MONSTER' ? s.defs.monsters[defenderRef.monsterId] : null;
  s.turnCtx.combat = {
    id: ctx.s.eventSeq + 1,
    phase: COMBAT_PHASE.COMBAT_START,
    attacker,
    defender: { ...defenderRef },
    monsterHp: monster ? monster.hp : null,
    mods: { [attackerUnitId]: [], ...(defenderRef.kind === 'UNIT' ? { [defenderRef.unitId]: [] } : {}) },
    triggers: [],
    cardsUsed: {},
    window: [],
    pending: null,
    exchanges: [],
  };
  const c = combatOf(ctx);
  emit(ctx, 'COMBAT_START', {
    combatId: c.id,
    attacker: viewOf(ctx, attacker),
    defender: viewOf(ctx, c.defender),
    tileId: s.units[attackerUnitId].currentTileId,
  });
  const unitIds = [attackerUnitId, ...(defenderRef.kind === 'UNIT' ? [defenderRef.unitId] : [])];
  firePassivesTx(ctx, HOOK.ON_COMBAT_START, unitIds, { combat: c });

  // PRE_COMBAT_CARD 창: 공격측 → 방어측 (사용 가능한 카드가 있는 쪽만)
  setCombatPhase(ctx, COMBAT_PHASE.PRE_COMBAT_CARD);
  const atkOwner = s.units[attackerUnitId].ownerId;
  c.window.push({ playerId: atkOwner, side: 'ATTACKER', unitId: attackerUnitId, window: 'COMBAT_ATTACKER' });
  if (defenderRef.kind === 'UNIT') {
    c.window.push({ playerId: s.units[defenderRef.unitId].ownerId, side: 'DEFENDER', unitId: defenderRef.unitId, window: 'COMBAT_DEFENDER' });
  }
  return advanceCardWindowTx(ctx);
}

/** 다음 카드 창으로. 사용 가능 카드가 없는 쪽은 자동 패스 */
function advanceCardWindowTx(ctx) {
  const s = ctx.s;
  const c = combatOf(ctx);
  while (c.window.length) {
    const w = c.window[0];
    if (isAlive(s.units[w.unitId]) && getPlayableCards(s, w.playerId, w.window, { userUnitId: w.unitId, combat: c }).length) {
      c.pending = { kind: 'COMBAT_CARD', ...w };
      emit(ctx, 'COMBAT_CARD_WINDOW', { combatId: c.id, ...c.pending });
      return 'AWAIT_INPUT';
    }
    c.window.shift();
  }
  c.pending = null;
  resolveCombatTx(ctx);
  return 'DONE';
}

export function combatUseCardTx(ctx, playerId, payload) {
  const c = combatOf(ctx);
  const w = c?.pending;
  if (!w || w.playerId !== playerId) return { error: 'NOT_YOUR_WINDOW' };
  const r = useCardTx(ctx, playerId, payload, w.window, { userUnitId: w.unitId, combat: c });
  if (r.error) return r;
  if ((c.cardsUsed[playerId] ?? 0) >= (ctx.s.rules.combat.maxCardsPerSide ?? 1)) c.window.shift();
  return { status: advanceCardWindowTx(ctx) };
}

export function combatPassTx(ctx, playerId) {
  const c = combatOf(ctx);
  if (!c?.pending || c.pending.playerId !== playerId) return { error: 'NOT_YOUR_WINDOW' };
  emit(ctx, 'COMBAT_CARD_PASSED', { combatId: c.id, playerId, side: c.pending.side });
  c.window.shift();
  return { status: advanceCardWindowTx(ctx) };
}

function canCounter(ctx, ref) {
  if (ref.kind === 'MONSTER') return ctx.s.defs.monsters[ref.monsterId].counter ?? !!ctx.s.rules.combat.monsterCounter;
  const u = ctx.s.units[ref.unitId];
  if (hasFlag(ctx.s, u, 'blocksAction')) return false; // 기절 등 행동 불가 상태면 반격 불가
  return !!ctx.s.rules.combat.unitCounter || hasFlag(ctx.s, u, 'counter');
}

/** 1회 공격 교환 A→D */
function exchangeTx(ctx, aRef, dRef, { isCounter = false } = {}) {
  const s = ctx.s;
  const c = combatOf(ctx);
  const rules = s.rules;

  setCombatPhase(ctx, isCounter ? COMBAT_PHASE.COUNTER_ATTACK : COMBAT_PHASE.DICE_ROLL_PHASE);
  if (aRef.kind === 'UNIT') firePassivesTx(ctx, HOOK.ON_ATTACK_ROLL, [aRef.unitId], { combat: c });
  if (dRef.kind === 'UNIT') firePassivesTx(ctx, HOOK.ON_DEFEND_ROLL, [dRef.unitId], { combat: c });

  const modsFor = (ref, channel) => (ref.kind === 'UNIT'
    ? [...(c.mods[ref.unitId] ?? []).filter((m) => m.channel === channel), ...collectDiceModifiers(s, s.units[ref.unitId], channel)]
    : []);
  const diceOpts = { faces: rules.dice.faces, baseWeights: rules.dice.defaultWeights, minValue: 0, maxDiceCount: 1 };
  const atkRoll = rollDice(ctx.rng, { ...diceOpts, modifiers: modsFor(aRef, 'ATTACK') });
  const defRoll = rollDice(ctx.rng, { ...diceOpts, modifiers: modsFor(dRef, 'DEFENSE') });
  emit(ctx, 'COMBAT_DICE_ROLLED', {
    combatId: c.id, isCounter,
    attackerKey: refKey(aRef), defenderKey: refKey(dRef),
    attackRoll: { dice: atkRoll.dice, raw: atkRoll.raw, value: atkRoll.value, trace: atkRoll.trace },
    defenseRoll: { dice: defRoll.dice, raw: defRoll.raw, value: defRoll.value, trace: defRoll.trace },
  });

  // DAMAGE_CALC
  if (!isCounter) setCombatPhase(ctx, COMBAT_PHASE.DAMAGE_CALC);
  const A = viewOf(ctx, aRef);
  const D = viewOf(ctx, dRef);
  const atkBonus = A.atk - A.baseAtk;
  const defBonus = D.def - D.baseDef;
  const atkPower = A.baseAtk + atkRoll.value + atkBonus;
  const defPower = D.baseDef + defRoll.value + defBonus;
  const elementMult = elementMultiplier(rules, A.element, D.element);
  const critByFace = atkRoll.dice.some((f) => (rules.combat.critOnFaces ?? []).includes(f));
  const critRoll = ctx.rng.nextFloat(); // 항상 소비해 RNG 스트림을 안정적으로 유지
  const crit = critByFace || critRoll < A.critRate;
  const critMult = crit ? A.critDmg : 1;
  const dmg = computeDamage({ atkPower, defPower, elementMult, critMult, penaltyMult: D.penaltyMult, minDamageOnBreak: rules.combat.minDamageOnBreak ?? 0 });
  const record = {
    combatId: c.id, isCounter, attackerKey: A.key, defenderKey: D.key,
    atkPower, defPower, atk: A.baseAtk, atkDie: atkRoll.value, atkBonus, def: D.baseDef, defDie: defRoll.value, defBonus,
    elementMult, crit, critByFace, critMult, penaltyMult: D.penaltyMult, ...dmg,
    formula: `max(0, round((${atkPower} - ${defPower}) × ${elementMult} × ${critMult} × ${D.penaltyMult}))${dmg.diff > 0 && rules.combat.minDamageOnBreak ? ` [min ${rules.combat.minDamageOnBreak}]` : ''} = ${dmg.damage}`,
  };
  emit(ctx, 'COMBAT_DAMAGE_CALC', record);

  // 피해 적용
  if (dmg.damage > 0) {
    if (dRef.kind === 'UNIT') {
      changeHpTx(ctx, dRef.unitId, -dmg.damage, { source: 'COMBAT', sourceUnitId: aRef.unitId ?? null, combat: c });
    } else {
      c.monsterHp = Math.max(0, c.monsterHp - dmg.damage);
      emit(ctx, 'MONSTER_DAMAGED', { monsterId: dRef.monsterId, amount: dmg.damage, hp: c.monsterHp });
    }
  }
  if (dmg.defenseBroken) {
    emit(ctx, 'DEFENSE_BROKEN', { combatId: c.id, attackerKey: A.key, defenderKey: D.key, damage: dmg.damage });
    if (refAlive(ctx, dRef) && aRef.kind === 'UNIT') {
      for (const t of c.triggers.filter((x) => x.on === 'DEFENSE_BROKEN' && x.ownerUnitId === aRef.unitId)) {
        executeEffectsTx(ctx, t.effects, { sourceUnitId: aRef.unitId, targetType: 'COMBAT_TARGET', combat: c, timing: 'ON_ATTACK', origin: t.origin });
      }
      if (rules.combat.onDefenseBroken?.length) {
        executeEffectsTx(ctx, rules.combat.onDefenseBroken, { sourceUnitId: aRef.unitId, targetType: 'COMBAT_TARGET', combat: c, timing: 'ON_ATTACK', origin: 'rule:onDefenseBroken' });
      }
    }
  }
  if (aRef.kind === 'UNIT' && isAlive(s.units[aRef.unitId])) {
    firePassivesTx(ctx, HOOK.ON_DEAL_DAMAGE, [aRef.unitId], { combat: c, damage: dmg.damage, defenseBroken: dmg.defenseBroken, crit });
  }

  // POST_COMBAT: 이탈/보상
  if (!isCounter) setCombatPhase(ctx, COMBAT_PHASE.POST_COMBAT);
  const defeated = !refAlive(ctx, dRef);
  if (defeated) {
    emit(ctx, 'COMBAT_DEFEATED', { combatId: c.id, defenderKey: D.key, attackerKey: A.key });
    if (dRef.kind === 'MONSTER') emit(ctx, 'MONSTER_DEFEATED', { monsterId: dRef.monsterId, by: aRef.unitId });
    if (aRef.kind === 'UNIT' && isAlive(s.units[aRef.unitId])) {
      const winner = s.units[aRef.unitId];
      const bonus = dRef.kind === 'MONSTER'
        ? { drawCards: s.defs.monsters[dRef.monsterId].rewardCardCount ?? 0, heal: s.defs.monsters[dRef.monsterId].rewardHeal ?? 0 }
        : rules.combat.victoryBonus ?? {};
      for (const t of c.triggers.filter((x) => x.on === 'DEFEATED' && x.ownerUnitId === aRef.unitId)) {
        executeEffectsTx(ctx, t.effects, { sourceUnitId: aRef.unitId, targetType: 'SELF', combat: c, origin: t.origin });
      }
      emit(ctx, 'VICTORY_BONUS', { unitId: winner.id, ...bonus });
      if (bonus.heal) changeHpTx(ctx, winner.id, bonus.heal, { source: 'VICTORY_BONUS' });
      if (bonus.drawCards) drawCardsTx(ctx, winner.ownerId, bonus.drawCards);
    }
  }
  c.exchanges.push(record);
  return { ...record, defeated };
}

/** DICE_ROLL_PHASE ~ COMBAT_END 일괄 해결 */
export function resolveCombatTx(ctx) {
  const s = ctx.s;
  const c = combatOf(ctx);
  const a = c.attacker;
  const d = c.defender;
  const first = exchangeTx(ctx, a, d);
  let counter = null;
  if (!first.defeated && refAlive(ctx, a) && refAlive(ctx, d) && canCounter(ctx, d)) {
    counter = exchangeTx(ctx, d, a, { isCounter: true });
  }
  c.phase = COMBAT_PHASE.COMBAT_END;
  const result = {
    combatId: c.id,
    attackerKey: refKey(a),
    defenderKey: refKey(d),
    damageDealt: first.damage,
    damageTaken: counter?.damage ?? 0,
    defenderDefeated: !refAlive(ctx, d),
    attackerDefeated: !refAlive(ctx, a),
    countered: !!counter,
  };
  clearCombatStatusesTx(ctx, [a.unitId, d.unitId].filter(Boolean));
  emit(ctx, 'COMBAT_END', result);
  s.turnCtx.lastCombat = result;
  s.turnCtx.combat = null;
  return result;
}

/** 카드 창 없이 즉시 해결하는 순수 래퍼 (테스트/시뮬레이션용) */
export function simulateCombat(state, attackerUnitId, defenderRef) {
  return runTx(state, (ctx) => {
    const st = startCombatTx(ctx, attackerUnitId, defenderRef);
    if (st === 'AWAIT_INPUT') {
      ctx.s.turnCtx.combat.window = [];
      ctx.s.turnCtx.combat.pending = null;
      return resolveCombatTx(ctx);
    }
    return ctx.s.turnCtx.lastCombat ?? null;
  });
}

export { normalizeWeights, getUnit };
