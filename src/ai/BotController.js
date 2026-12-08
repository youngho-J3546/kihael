// CPU 봇 의사결정. 코어가 노출하는 상태 + 합법 선택지(getAllowedActions, pending, getPlayableCards)만 사용한다.
// decide(state) -> action | null   (봇 차례가 아니면 null)

import { SeededRNG } from '../core/SeededRNG.js';
import { getAllowedActions, getExpectedActor, ACTION } from '../core/TurnManager.js';
import { PHASE, getActivePlayerId, getUnit, getUnitsOnTile } from '../core/GameState.js';
import { isAlive, canMove, getLeader, getEffectiveStats, hasStatus } from '../core/CharacterSystem.js';
import { getPlayableCards, resolveTargets } from '../core/EffectResolver.js';
import { estimateCombat, unitCombatView, monsterCombatView } from '../core/CombatEngine.js';
import { TILE, reachableWithin, computeDistanceField } from '../core/MapGraph.js';
import { computeWeights } from '../core/DiceSystem.js';

/**
 * 성향별 휴리스틱 가중치
 *  distance : 결승점 1칸 단축 가치          heal    : HP 1 회복 가치
 *  hazard   : 피해 1 회피 가치              combat  : 기대 피해 교환 가치
 *  risk     : 받는 피해 가중(생존 성향)      kill/death : 처치/사망 확률 가치
 *  cards.*  : 카드 카테고리 배율            useThreshold : 카드 사용 최소 점수
 *  jitter   : 동점/미세 차이 변주 폭
 */
export const BOT_PROFILES = Object.freeze({
  BALANCED:   { distance: 3, heal: 1.2, hazard: 1.5, combat: 1.2, risk: 1.2, kill: 8,  death: 14, cardDraw: 1.5,
    cards: { MOVE: 1.0, COMBAT: 1.0, DEBUFF: 1.0, BUFF: 1.0, UTILITY: 1.0 }, useThreshold: 2.5, jitter: 0.3 },
  RUSHER:     { distance: 4, heal: 1.2, hazard: 1.6, combat: 0.9, risk: 1.2, kill: 6,  death: 18, cardDraw: 1.0,
    cards: { MOVE: 1.6, COMBAT: 1.0, DEBUFF: 0.9, BUFF: 0.9, UTILITY: 0.8 }, useThreshold: 2.0, jitter: 0.3 },
  AGGRESSIVE: { distance: 2.5, heal: 0.8, hazard: 1.0, combat: 2.2, risk: 0.7, kill: 14, death: 10, cardDraw: 1.2,
    cards: { MOVE: 0.8, COMBAT: 1.7, DEBUFF: 1.5, BUFF: 1.0, UTILITY: 1.0 }, useThreshold: 2.0, jitter: 0.3 },
  CAUTIOUS:   { distance: 3.5, heal: 2.0, hazard: 1.8, combat: 1.0, risk: 1.6, kill: 6,  death: 20, cardDraw: 1.5,
    cards: { MOVE: 0.9, COMBAT: 0.8, DEBUFF: 1.0, BUFF: 1.6, UTILITY: 1.1 }, useThreshold: 3.0, jitter: 0.2 },
});
export const BOT_MODES = Object.freeze(Object.keys(BOT_PROFILES));

const GOAL_SCORE = 1000;
const UNREACHABLE_PENALTY = -60;

export class BotController {
  constructor({ mode = 'BALANCED', seed = 'bot', overrides = {} } = {}) {
    this.mode = BOT_PROFILES[mode] ? mode : 'BALANCED';
    this.w = { ...BOT_PROFILES[this.mode], ...overrides, cards: { ...BOT_PROFILES[this.mode].cards, ...(overrides.cards ?? {}) } };
    this.seed = seed;
  }

  /** 상태별로 결정론적인 RNG (같은 상태 → 같은 결정, 게임 RNG 는 건드리지 않음) */
  rngFor(s) {
    return new SeededRNG(`${this.seed}|${s.seed}|${s.eventSeq}|${s.rngState}`);
  }

  decide(s, playerId = null) {
    const allowed = getAllowedActions(s);
    if (!allowed.length) return null;
    if (s.phase === PHASE.MATCH_INIT) return { type: ACTION.START_MATCH };
    const actor = getExpectedActor(s);
    if (playerId != null && actor !== playerId) return null;
    const rng = this.rngFor(s);

    if (s.phase === PHASE.PRE_MOVE_ACTION) return this.decidePreMove(s, actor, rng);
    if (s.phase === PHASE.MOVING) {
      const pending = s.turnCtx.move.pending;
      if (pending.kind === 'BRANCH_CHOICE') {
        const scored = this.scoreBranchOptions(s, pending, rng);
        return { type: ACTION.CHOOSE_BRANCH, playerId: actor, payload: { tileId: scored[0].tileId }, debug: scored };
      }
      if (pending.kind === 'PASS_ENCOUNTER') return this.decideEncounter(s, actor, pending);
    }
    if (s.phase === PHASE.COMBAT) {
      const w = s.turnCtx.combat.pending;
      const best = this.pickCard(s, actor, w.window, w.unitId, rng);
      return best ? { type: ACTION.USE_CARD, playerId: actor, payload: best.payload, debug: best } : { type: ACTION.PASS, playerId: actor };
    }
    return null;
  }

  // ───────────── 이동 전 ─────────────
  decidePreMove(s, pid, rng) {
    const current = getUnit(s, s.turnCtx.activeUnitId);
    const best = this.pickMover(s, pid);
    if (best && current && best.id !== current.id && s.turnCtx.cardsUsed === 0) {
      return { type: ACTION.SELECT_UNIT, playerId: pid, payload: { unitId: best.id } };
    }
    const card = this.pickCard(s, pid, 'PRE_MOVE', s.turnCtx.activeUnitId, rng);
    if (card) return { type: ACTION.USE_CARD, playerId: pid, payload: card.payload, debug: card };
    return { type: ACTION.ROLL_DICE, playerId: pid };
  }

  /** 이동할 유닛: RUSHER 는 결승점 최근접, CAUTIOUS 는 HP 여유 있는 쪽, 그 외 리더 우선 */
  pickMover(s, pid) {
    const units = s.players[pid].unitIds.map((id) => s.units[id]).filter((u) => canMove(s, u));
    if (!units.length) return null;
    const dist = (u) => s.map.distanceToGoal[u.currentTileId] ?? 999;
    const ratio = (u) => u.hp / getEffectiveStats(s, u).maxHp;
    const leader = getLeader(s, pid);
    // RUSHER 도 빈사(HP 40% 미만) 유닛은 앞세우지 않는다 — 한 유닛에 피해가 몰려 전멸하는 것을 방지
    const rushBias = (u) => (this.mode === 'RUSHER' && ratio(u) >= 0.4 ? 2 : 1);
    const score = (u) => -dist(u) * rushBias(u) - (ratio(u) < 0.4 ? 4 : 0)
      + (this.mode === 'CAUTIOUS' ? ratio(u) * 6 : 0)
      + (u.id === leader?.id ? 1.5 : 0);
    return [...units].sort((a, b) => score(b) - score(a) || a.slot - b.slot)[0];
  }

  // ───────────── 갈림길 ─────────────
  /** 각 후보에 대해 남은 이동력만큼 앞을 내다본 최고 경로 점수. 내림차순 정렬된 배열 반환 */
  scoreBranchOptions(s, pending, rng) {
    const mv = s.turnCtx.move;
    const u = s.units[pending.unitId];
    const baseDist = s.map.distanceToGoal[u.currentTileId] ?? 0;
    const memo = new Map();
    const scored = pending.options.map((o) => {
      const raw = this.bestPathScore(s, u, o.tileId, mv.remaining - 1, baseDist, memo, 0);
      return { tileId: o.tileId, raw, score: raw + rng.nextFloat() * this.w.jitter };
    });
    return scored.sort((a, b) => b.score - a.score);
  }

  bestPathScore(s, u, tileId, stepsLeft, baseDist, memo, depth) {
    const key = `${tileId}|${stepsLeft}`;
    if (memo.has(key)) return memo.get(key);
    const tile = s.map.tiles[tileId];
    let v;
    if (tile.type === TILE.GOAL) v = GOAL_SCORE;
    else if (stepsLeft <= 0 || depth > 24 || !tile.next.length) v = this.landingScore(s, u, tileId, baseDist);
    else {
      // 통과 피해: 지나가기만 해도 HP 손실 → hazard 가중치로 감점 (HP가 낮을수록 더 크게)
      const pass = tile.passDamage ? this.w.hazard * tile.passDamage * (1 + (1 - u.hp / getEffectiveStats(s, u).maxHp) * 2) : 0;
      v = Math.max(...tile.next.map((n) => this.bestPathScore(s, u, n, stepsLeft - 1, baseDist, memo, depth + 1))) - pass;
    }
    memo.set(key, v);
    return v;
  }

  distanceScore(s, tileId, baseDist) {
    const d = s.map.distanceToGoal[tileId];
    return d == null ? UNREACHABLE_PENALTY : this.w.distance * (baseDist - d);
  }

  /** 착지 타일 점수: 거리 단축 + 타일 효과 + 같은 칸 적과의 전투 기대값 */
  landingScore(s, u, tileId, baseDist) {
    const W = this.w;
    const tile = s.map.tiles[tileId];
    const st = getEffectiveStats(s, u);
    const lowHp = 1 + 2 * (1 - u.hp / st.maxHp);
    const dflt = s.rules.tileDefaults ?? {};
    let score = this.distanceScore(s, tileId, baseDist);
    switch (tile.type) {
      case TILE.HEAL: score += W.heal * Math.min(tile.value ?? dflt.HEAL ?? 0, st.maxHp - u.hp) * lowHp; break;
      case TILE.DAMAGE: {
        const dmg = tile.value ?? dflt.DAMAGE ?? 0;
        score -= dmg >= u.hp ? W.death * 3 : W.hazard * dmg * lowHp;
        break;
      }
      case TILE.TRAP: {
        const trap = s.map.traps[tile.trap_id] ?? {};
        const dmg = trap.damage ?? 0;
        score -= dmg >= u.hp ? W.death * 3 : W.hazard * dmg * lowHp;
        if (trap.status) score -= W.hazard * 2.5;
        break;
      }
      case TILE.CARD_DRAW: score += W.cardDraw * (tile.value ?? 1); break;
      case TILE.PUSH: score -= W.distance * (tile.value ?? dflt.PUSH ?? 1); break;
      case TILE.WARP: score += this.distanceScore(s, tile.value, baseDist) - this.distanceScore(s, tileId, baseDist); break;
      case TILE.MONSTER: {
        const m = s.defs.monsters[tile.enemy_id];
        if (m) score += this.combatScore(s, unitCombatView(s, u.id), monsterCombatView(m), m.rewardCardCount ?? 0);
        break;
      }
      default: break;
    }
    const foes = getUnitsOnTile(s, tileId, { excludeOwnerId: u.ownerId });
    if (foes.length && tile.type !== TILE.MONSTER) {
      const f = [...foes].sort((a, b) => a.hp - b.hp)[0];
      score += this.combatScore(s, unitCombatView(s, u.id), unitCombatView(s, f.id), 1);
    }
    return score;
  }

  combatScore(s, A, D, reward = 0) {
    const W = this.w;
    const e = estimateCombat(s, A, D);
    return W.combat * (e.dealt - e.taken * W.risk) + e.killChance * (W.kill + reward * W.cardDraw) - e.deathChance * W.death;
  }

  // ───────────── 지나치기 조우 ─────────────
  decideEncounter(s, pid, pending) {
    const mv = s.turnCtx.move;
    const u = s.units[pending.unitId];
    let best = null;
    for (const tid of pending.targets) {
      if (!isAlive(s.units[tid])) continue;
      const sc = this.combatScore(s, unitCombatView(s, u.id), unitCombatView(s, tid), 1) - this.w.distance * mv.remaining * 0.8;
      if (!best || sc > best.score) best = { targetId: tid, score: sc };
    }
    const engage = !!best && best.score > 0;
    return { type: ACTION.RESOLVE_ENCOUNTER, playerId: pid, payload: { engage, targetId: engage ? best.targetId : null }, debug: best };
  }

  // ───────────── 카드 ─────────────
  /** 사용 가능 카드 × 후보 대상 중 최고 점수. useThreshold 미만이면 null(=PASS) */
  pickCard(s, pid, window, userUnitId, rng) {
    const combat = s.turnCtx.combat ?? null;
    const cards = getPlayableCards(s, pid, window, { userUnitId, combat });
    const options = this.evaluateCards(s, pid, cards, userUnitId, combat);
    for (const o of options) o.score += rng.nextFloat() * this.w.jitter * 0.5;
    options.sort((a, b) => b.score - a.score);
    const best = options[0];
    return best && best.score >= this.w.useThreshold ? best : null;
  }

  evaluateCards(s, pid, cardIds, userUnitId, combat) {
    const out = [];
    for (const cardId of cardIds) {
      const def = s.defs.abilities[cardId];
      for (const cand of this.targetCandidates(s, def, userUnitId, combat)) {
        const tgt = resolveTargets(s, def.targetType, { sourceUnitId: userUnitId, requestedTargetId: cand.targetId, requestedTileId: cand.tileId, combat });
        let score = 0;
        for (const eff of def.effects) score += this.effectScore(s, eff, { pid, userUnitId, unitIds: tgt.unitIds, tileId: cand.tileId, combat, timing: def.timing });
        score = score * (this.w.cards[def.category] ?? 1) - (def.cost ?? 0) * 0.6;
        out.push({ cardId, score, payload: { cardId, targetId: cand.targetId ?? null, tileId: cand.tileId ?? null } });
      }
    }
    return out;
  }

  targetCandidates(s, def, userUnitId, combat) {
    const u = s.units[userUnitId];
    switch (def.targetType) {
      case 'ALLY_ONE': return s.players[u.ownerId].unitIds.filter((id) => isAlive(s.units[id])).map((targetId) => ({ targetId }));
      case 'ENEMY_ONE': {
        const opp = combat ? [combat.attacker.unitId, combat.defender.unitId].find((id) => id && s.units[id]?.ownerId !== u.ownerId) : null;
        const ids = opp ? [opp] : Object.values(s.units).filter((x) => isAlive(x) && x.ownerId !== u.ownerId).map((x) => x.id);
        return ids.map((targetId) => ({ targetId }));
      }
      case 'TILE': {
        const range = def.effects.find((e) => e.op === 'TELEPORT_TO_TILE')?.params?.range ?? 4;
        const tiles = reachableWithin(s.map, u.currentTileId, range).filter((t) => s.map.tiles[t].type !== TILE.GOAL);
        return tiles.length ? tiles.map((tileId) => ({ tileId })) : [{ tileId: null }];
      }
      default: return [{}];
    }
  }

  effectScore(s, eff, env) {
    const W = this.w;
    const p = eff.params ?? {};
    const user = s.units[env.userUnitId];
    const targets = env.unitIds.map((id) => s.units[id]).filter(isAlive);
    const distOf = (u) => s.map.distanceToGoal[u.currentTileId] ?? 99;
    const mine = (u) => u.ownerId === user.ownerId;
    const ratio = (u) => u.hp / getEffectiveStats(s, u).maxHp;
    const threat = (u) => 10 / (distOf(u) + 1); // 결승점 근처의 적일수록 위협
    const debuffed = (u) => u.debuffs.length > 0;
    switch (eff.op) {
      case 'MODIFY_DICE_VALUE': {
        const ch = p.dice ?? (env.timing === 'ON_ATTACK' ? 'ATTACK' : env.timing === 'ON_DEFEND' ? 'DEFENSE' : 'MOVE');
        if (ch === 'MOVE') {
          if (!targets.every(mine)) return 0;
          const gain = p.setValue != null ? p.setValue - 3.5 : (p.delta ?? 0) * (p.condition ? 0.5 : 1);
          const d = distOf(user);
          const reach = p.setValue != null ? p.setValue >= d : 6 + (p.delta ?? 0) >= d && d > 3;
          return W.distance * gain * 0.6 + (reach ? W.distance * 4 : 0);
        }
        if (!env.combat) return 0.5;
        return W.combat * 1.5 * (p.delta ?? (p.setValue != null ? p.setValue - 3.5 : 0));
      }
      case 'SET_DICE_WEIGHTS': {
        if ((p.dice ?? 'MOVE') !== 'MOVE') return env.combat ? W.combat : 0.5;
        const faces = s.rules.dice.faces;
        const mods = Object.entries(p.weights ?? {}).map(([f, v]) => ({ kind: 'weight', op: p.mode ?? 'set', face: Number(f), value: v }));
        const { weights } = computeWeights(faces, s.rules.dice.defaultWeights, mods);
        const tot = weights.reduce((a, b) => a + b, 0);
        const ev = faces.reduce((a, f, i) => a + f * weights[i], 0) / tot;
        return W.distance * (ev - 3.5) * 0.8;
      }
      case 'MODIFY_HP': {
        const d = p.delta ?? 0;
        let sc = 0;
        for (const t of targets) {
          if (d > 0 && mine(t)) {
            const eff = Math.min(d, getEffectiveStats(s, t).maxHp - t.hp);
            const r = ratio(t);
            sc += eff * W.heal * (1 + 3 * (1 - r) ** 2) * (r < 0.4 ? 2 : 1);
          } else if (d < 0 && !mine(t)) {
            const dmg = Math.min(-d, t.hp);
            sc += dmg * W.combat + (dmg >= t.hp ? W.kill : 0) + (debuffed(t) ? 1 : 0) + threat(t) * 0.3;
          }
        }
        return sc;
      }
      case 'APPLY_DEBUFF': {
        let sc = 0;
        const reg = s.rules.statusEffects[p.id] ?? {};
        for (const t of targets) {
          if (mine(t)) continue;
          if (hasStatus(t, p.id)) continue; // 중복 부여 가치 없음
          if (reg.flags?.blocksMove || reg.flags?.blocksAction) sc += 1.5 * threat(t) * (reg.flags.blocksAction ? 1.3 : 1);
          if (reg.dot) sc += reg.dot * (p.duration ?? 1) * W.combat * 0.8;
          if (reg.modifiers) sc += 1.2 * threat(t) * 0.6;
          if (reg.stats || reg.damageTakenMult) sc += 1.5;
          if (debuffed(t)) sc += 1; // 이미 약화된 적에게 연계
        }
        return sc;
      }
      case 'APPLY_BUFF': {
        let sc = 0;
        const reg = s.rules.statusEffects[p.id] ?? {};
        for (const t of targets) {
          if (!mine(t)) continue;
          if (reg.absorb || p.id === 'shield') sc += (p.amount ?? 0) * W.heal * 0.5 * (0.2 + 2 * (1 - ratio(t))); // 풀피일수록 가치 낮음
          else if (reg.flags?.counter) sc += env.combat ? W.combat * 2 : 0;
          else if (reg.stats) sc += env.combat ? W.combat * 2 : 0.6;
          else sc += 0.5;
        }
        return sc;
      }
      case 'PUSH_STEPS': {
        const st = p.steps ?? 0;
        let sc = 0;
        for (const t of targets) {
          if (st > 0 && mine(t)) sc += W.distance * Math.min(st, distOf(t)) + (st >= distOf(t) ? GOAL_SCORE : 0);
          if (st < 0 && !mine(t)) sc += -st * 0.8 * threat(t);
        }
        return sc;
      }
      case 'TELEPORT_TO_TILE': {
        if (env.tileId == null) return 0;
        return this.landingScore(s, user, env.tileId, distOf(user));
      }
      case 'DRAW_CARDS': {
        const p0 = s.players[env.pid];
        const room = s.rules.handLimit - (p0.hand.length - 1);
        return Math.min(p.count ?? 1, Math.max(0, room)) * W.cardDraw;
      }
      case 'DISCARD_RANDOM_ENEMY_CARD':
        return targets.some((t) => !mine(t) && s.players[t.ownerId].hand.length > 0) ? 1.5 * (p.count ?? 1) : 0;
      case 'ADD_COMBAT_TRIGGER':
        return env.combat ? W.combat * 2 : 0;
      default:
        return 0;
    }
  }
}

/** 함수형 진입점 */
export function decideAction(state, { mode = 'BALANCED', seed = 'bot' } = {}) {
  return new BotController({ mode, seed }).decide(state);
}

export { computeDistanceField };
