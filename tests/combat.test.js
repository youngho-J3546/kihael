// [5/10] 전투: 속성 상성 · 크리티컬 · HP 0 이탈 · 반격
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulateCombat, elementMultiplier, computeDamage } from '../src/core/CombatEngine.js';
import { makeState, mutate, types, loadBundle } from './helpers.js';

const fix = (s, unitId, channel, value) =>
  s.units[unitId].diceMods.push({ channel, kind: 'fixedFace', op: 'set', value, expires: 'COMBAT' });

/** P1:0 공격자 vs P2:0 방어자, 크리 확률 0, 주사위 고정 */
function duel(attacker, defender, atkDie, defDie, extra = () => {}) {
  const s = mutate(makeState({
    players: [
      { id: 'P1', party: { members: [attacker] }, deck: ['insight', 'insight'] },
      { id: 'P2', party: { members: [defender] }, deck: [] },
    ],
  }), (x) => {
    x.units['P1:0'].baseStats.critRate = 0;
    x.units['P2:0'].baseStats.critRate = 0;
    fix(x, 'P1:0', 'ATTACK', atkDie);
    fix(x, 'P2:0', 'DEFENSE', defDie);
    extra(x);
  });
  return simulateCombat(s, 'P1:0', { kind: 'UNIT', unitId: 'P2:0' });
}
const calc = (r) => r.events.find((e) => e.type === 'COMBAT_DAMAGE_CALC' && !e.isCounter);

test('속성 배율표', () => {
  const { rules } = loadBundle();
  assert.equal(elementMultiplier(rules, 'FIRE', 'WIND'), 1.25);
  assert.equal(elementMultiplier(rules, 'FIRE', 'WATER'), 0.8);
  assert.equal(elementMultiplier(rules, 'FIRE', 'FIRE'), 1);
  assert.equal(elementMultiplier(rules, 'NEUTRAL', 'WIND'), 1);
});

test('기본 공식 + 최소 보장 피해', () => {
  assert.deepEqual(computeDamage({ atkPower: 9, defPower: 5 }), { diff: 4, damage: 4, defenseBroken: true });
  assert.deepEqual(computeDamage({ atkPower: 5, defPower: 9 }), { diff: -4, damage: 0, defenseBroken: false });
  assert.equal(computeDamage({ atkPower: 6, defPower: 5, elementMult: 0.4, minDamageOnBreak: 1 }).damage, 1);
});

test('유리 상성: 화(5+4) vs 지(4+2)... FIRE→WIND 1.25배', () => {
  // ember_sage(FIRE, ATK5) vs wind_scout(WIND, DEF2): (5+4)-(2+2)=5 ×1.25 = 6.25 → 6
  const r = duel('ember_sage', 'wind_scout', 4, 2);
  const c = calc(r);
  assert.equal(c.elementMult, 1.25);
  assert.equal(c.damage, 6);
  assert.equal(r.state.units['P2:0'].hp, 9 - 6);
  assert.ok(types(r.events).includes('DEFENSE_BROKEN'));
});

test('불리 상성: FIRE→WATER 0.8배', () => {
  // ember_sage vs tide_lancer(WATER, DEF3, 패시브 방어+1): 9 - (3+2+1)=3 ×0.8 = 2.4 → 2
  const r = duel('ember_sage', 'tide_lancer', 4, 2);
  const c = calc(r);
  assert.equal(c.elementMult, 0.8);
  assert.equal(c.defPower, 6);
  assert.equal(c.damage, 2);
});

test('크리티컬: 공격 주사위 6 → critDmg 배율, 확률 0 이면 일반', () => {
  // spark_gunner(FIRE ATK4 critDmg 2.0) vs grave_monk(NEUTRAL DEF3): (4+6)-(3+1)=6 ×2 = 12
  const crit = calc(duel('spark_gunner', 'grave_monk', 6, 1));
  assert.equal(crit.crit, true);
  assert.equal(crit.critByFace, true);
  assert.equal(crit.damage, 12);
  // critRate 100% 강제 (눈금 5)
  const forced = calc(duel('spark_gunner', 'grave_monk', 5, 1, (x) => { x.units['P1:0'].baseStats.critRate = 1; }));
  assert.equal(forced.crit, true);
  assert.equal(forced.critByFace, false);
  assert.equal(forced.damage, 10);
  const normal = calc(duel('spark_gunner', 'grave_monk', 5, 1));
  assert.equal(normal.crit, false);
  assert.equal(normal.damage, 5);
});

test('HP 0 이탈: DEFEATED·RETIRED·승리 보너스(카드)·파티 전멸', () => {
  // ember_sage 6+5=11 vs mist_runner(WIND DEF1 HP7) 1+1=2 → 9 ×1.25 = 11.25 → 11 ≥ 7
  const r = duel('ember_sage', 'mist_runner', 5, 1);
  const t = types(r.events);
  for (const e of ['UNIT_DEFEATED', 'UNIT_RETIRED', 'COMBAT_DEFEATED', 'VICTORY_BONUS', 'PARTY_WIPED']) assert.ok(t.includes(e), e);
  assert.equal(r.state.units['P2:0'].alive, false);
  assert.equal(r.state.units['P2:0'].hp, 0);
  assert.equal(r.state.players.P1.hand.length, 1); // victoryBonus.drawCards = 1
  assert.equal(r.value.defenderDefeated, true);
  assert.equal(r.value.countered, false);
  // 순서: 피해 계산 → 피해 → 이탈 → 보너스
  assert.ok(t.indexOf('COMBAT_DAMAGE_CALC') < t.indexOf('UNIT_DEFEATED'));
  assert.ok(t.indexOf('UNIT_DEFEATED') < t.indexOf('VICTORY_BONUS'));
});

test('반격: 방어자가 counter 버프 보유 & 생존 시 COUNTER_ATTACK', () => {
  const r = duel('wind_scout', 'iron_warden', 3, 3, (x) => {
    x.units['P2:0'].buffs.push({ id: 'counter', duration: 1, expires: 'COMBAT' });
    fix(x, 'P2:0', 'ATTACK', 4);
    fix(x, 'P1:0', 'DEFENSE', 1);
  });
  assert.equal(r.value.countered, true);
  const counter = r.events.find((e) => e.type === 'COMBAT_DAMAGE_CALC' && e.isCounter);
  // iron_warden ATK3+4=7 vs wind_scout DEF2+1=3 → 4 ×(EARTH→WIND 0.8)=3.2 → 3
  assert.equal(counter.damage, 3);
  assert.equal(r.state.units['P2:0'].buffs.length, 0); // COMBAT 만료
});

test('몬스터 전투: 처치 시 rewardCardCount/rewardHeal, 몬스터는 반격', () => {
  let s = mutate(makeState({ players: [
    { id: 'P1', party: { members: ['ember_sage'] }, deck: ['insight', 'insight'] },
    { id: 'P2', party: { members: ['wind_scout'] }, deck: [] },
  ] }), (x) => { x.units['P1:0'].hp = 5; fix(x, 'P1:0', 'ATTACK', 6); });
  const win = simulateCombat(s, 'P1:0', { kind: 'MONSTER', monsterId: 'goblin' });
  assert.ok(types(win.events).includes('MONSTER_DEFEATED'));
  assert.equal(win.state.players.P1.hand.length, 1);
  assert.equal(win.state.units['P1:0'].hp, 6); // rewardHeal 1
  s = mutate(s, (x) => { x.units['P1:0'].diceMods = []; fix(x, 'P1:0', 'ATTACK', 1); });
  const lose = simulateCombat(s, 'P1:0', { kind: 'MONSTER', monsterId: 'stone_golem' });
  assert.equal(lose.value.countered, true);
});

test('전투 카드 트리거: 분쇄(방어 붕괴 시 기절)', () => {
  const r = duel('ember_sage', 'iron_warden', 6, 1, (x) => {
    x.units['P1:0'].baseStats.critRate = 0;
  });
  assert.ok(types(r.events).includes('DEFENSE_BROKEN'));
  // 트리거 직접 등록 버전은 effects.test.js 에서 카드 흐름으로 검증
});

test('반격 불가: 전투 중 기절한 방어자는 반격하지 않는다', async () => {
  const { started: st, mutate: mu, dispatch: dp } = await import('./helpers.js');
  let s = st({
    map: { mapId: 'm', name: 'm', startTileId: 0, goalTileId: 3, traps: {}, tiles: [
      { id: 0, x: 0, y: 0, type: 'START', next: [1] }, { id: 1, x: 1, y: 0, type: 'NORMAL', next: [2] },
      { id: 2, x: 2, y: 0, type: 'NORMAL', next: [3] }, { id: 3, x: 3, y: 0, type: 'GOAL', next: [] }] },
    players: [
      { id: 'P1', party: { members: ['ember_sage'] }, deck: ['shatter', 'shatter', 'shatter', 'shatter'] },
      { id: 'P2', party: { members: ['iron_warden'] }, deck: [] },
    ],
  });
  s = mu(s, (x) => {
    x.units['P2:0'].currentTileId = 1; x.players.P1.energy = 5;
    x.units['P1:0'].diceMods.push({ channel: 'MOVE', kind: 'fixedFace', op: 'set', value: 1, expires: 'ROLL' });
    x.units['P1:0'].diceMods.push({ channel: 'ATTACK', kind: 'fixedFace', op: 'set', value: 5, expires: 'COMBAT' });
    x.units['P2:0'].diceMods.push({ channel: 'DEFENSE', kind: 'fixedFace', op: 'set', value: 1, expires: 'COMBAT' });
  });
  let r = dp(s, { type: 'ROLL_DICE' });
  r = dp(r.state, { type: 'USE_CARD', payload: { cardId: 'shatter' } });
  assert.ok(r.events.some((e) => e.type === 'STATUS_APPLIED' && e.statusId === 'stun'));
  assert.ok(!r.events.some((e) => e.type === 'COMBAT_DICE_ROLLED' && e.isCounter));
});
