// [6/10] 캐릭터 스탯 · 패시브 훅 · 파티 편성
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateParty, getEffectiveStats, orderUnitsForHook, firePassivesTx, HOOK } from '../src/core/CharacterSystem.js';
import { changeHpTx } from '../src/core/EffectResolver.js';
import { runTx } from '../src/core/GameState.js';
import { loadBundle, makeState, mutate, types, dispatch } from './helpers.js';

const bundle = loadBundle();
const chars = Object.fromEntries(bundle.characters.characters.map((c) => [c.id, c]));

test('characters.json: 4명 이상, 서로 다른 속성/패시브', () => {
  const list = bundle.characters.characters;
  assert.ok(list.length >= 4);
  assert.ok(new Set(list.map((c) => c.element)).size >= 4);
  assert.ok(new Set(list.map((c) => c.passiveId)).size >= 4);
});

test('파티 코스트 초과 검증', () => {
  const r = validateParty(bundle.rules, chars, { members: ['iron_warden', 'ember_sage', 'dawn_cleric', 'tide_lancer'] });
  assert.equal(r.ok, false);
  assert.equal(r.cost, 12);
  assert.ok(r.errors.some((e) => e.code === 'PARTY_COST_EXCEEDED'));
  assert.ok(validateParty(bundle.rules, chars, { members: ['iron_warden', 'wind_scout', 'drum_captain'] }).ok);
  assert.throws(() => makeState({ players: [
    { id: 'P1', party: { members: ['iron_warden', 'ember_sage', 'dawn_cleric', 'tide_lancer'] }, deck: [] },
    { id: 'P2', party: { members: ['ember_sage'] }, deck: [] },
  ] }), /PARTY_COST|코스트/);
});

test('파티 인원/중복 규칙', () => {
  assert.ok(validateParty(bundle.rules, chars, { members: [] }).errors.some((e) => e.code === 'PARTY_SIZE'));
  assert.ok(validateParty(bundle.rules, chars, { members: ['mist_runner', 'mist_runner'] }).errors.some((e) => e.code === 'DUPLICATE_CHARACTER'));
  const rules = { ...bundle.rules, party: { ...bundle.rules.party, allowDuplicateChars: true } };
  assert.ok(validateParty(rules, chars, { members: ['mist_runner', 'mist_runner'] }).ok);
});

test('스탯 계산: (기본 + flat) × (1 + pct), hp 클램프', () => {
  const s = mutate(makeState(), (x) => {
    const u = x.units['P2:0']; // ember_sage ATK5
    u.buffs.push({ id: 'rage', duration: 1 }); // +2 flat
    u.debuffs.push({ id: 'weaken', duration: 1 }); // -30%
    u.hp = 999;
  });
  const st = getEffectiveStats(s, s.units['P2:0']);
  assert.equal(st.atk, 5); // (5+2)×0.7 = 4.9 → 5
  assert.equal(st.hp, 10);
});

test('패시브 훅 발동 순서: 활성 플레이어 → 리더 → 슬롯 순', () => {
  const s = makeState({ players: [
    { id: 'P1', party: { members: ['drum_captain', 'wind_scout', 'iron_warden'], leaderIndex: 1 }, deck: [] },
    { id: 'P2', party: { members: ['iron_warden', 'drum_captain'] }, deck: [] },
  ] });
  assert.deepEqual(orderUnitsForHook(s, Object.keys(s.units)), ['P1:1', 'P1:0', 'P1:2', 'P2:0', 'P2:1']);
  const p2first = { ...s, activePlayerIndex: 1 };
  assert.deepEqual(orderUnitsForHook(p2first, Object.keys(s.units)), ['P2:0', 'P2:1', 'P1:1', 'P1:0', 'P1:2']);
});

test('ON_MATCH_START 패시브(전투의 북) → 양 플레이어 순서대로 드로우', () => {
  const s = makeState({ players: [
    { id: 'P1', party: { members: ['drum_captain'] }, deck: ['insight', 'insight', 'insight', 'insight', 'insight'] },
    { id: 'P2', party: { members: ['drum_captain'] }, deck: ['insight', 'insight', 'insight', 'insight', 'insight'] },
  ] });
  const r = dispatch(s, { type: 'START_MATCH' });
  const fired = r.events.filter((e) => e.type === 'PASSIVE_TRIGGERED' && e.hook === 'ON_MATCH_START').map((e) => e.unitId);
  assert.deepEqual(fired, ['P1:0', 'P2:0']);
  assert.equal(r.state.players.P2.hand.length, 4); // 시작 3 + 패시브 1
});

test('ON_TAKE_DAMAGE(강철 의지): HP 50% 미만 시 1회만 발동', () => {
  const s = makeState();
  const r = runTx(s, (ctx) => {
    changeHpTx(ctx, 'P1:0', -3); // 11/14 → 미발동
    changeHpTx(ctx, 'P1:0', -5); // 6/14 → 발동
    changeHpTx(ctx, 'P1:0', -1); // 같은 턴 → 미발동(oncePerTurn)
  });
  const fired = r.events.filter((e) => e.type === 'PASSIVE_TRIGGERED');
  assert.equal(fired.length, 1);
  assert.equal(fired[0].passiveId, 'iron_will');
  assert.ok(r.state.units['P1:0'].buffs.some((b) => b.id === 'guard'));
});

test('리더 전용 오라(새벽의 오라): 리더일 때만 ON_TURN_START 발동', () => {
  const s = mutate(makeState({ players: [
    { id: 'P1', party: { members: ['dawn_cleric', 'iron_warden'] }, deck: [] },
    { id: 'P2', party: { members: ['ember_sage'] }, deck: [] },
  ] }), (x) => { x.units['P1:1'].hp = 10; });
  const r = runTx(s, (ctx) => firePassivesTx(ctx, HOOK.ON_TURN_START, ['P1:0', 'P1:1']));
  assert.equal(r.state.units['P1:1'].hp, 11);
  const nonLeader = mutate(s, (x) => { x.players.P1.leaderId = 'P1:1'; });
  const r2 = runTx(nonLeader, (ctx) => firePassivesTx(ctx, HOOK.ON_TURN_START, ['P1:0', 'P1:1']));
  assert.equal(r2.value.length, 0);
});

test('PARTY_WIPED: 마지막 생존자 사망 시 1회, 리더 승계, ON_DEFEAT 발동', () => {
  const s = makeState({ players: [
    { id: 'P1', party: { members: ['iron_warden'] }, deck: [] },
    { id: 'P2', party: { members: ['grave_monk', 'mist_runner'] }, deck: [] },
  ] });
  const r = runTx(s, (ctx) => {
    changeHpTx(ctx, 'P2:0', -99, { sourceUnitId: 'P1:0' }); // 리더 사망 → ON_DEFEAT 로 동료 회복
    changeHpTx(ctx, 'P2:1', -99);
  });
  const t = types(r.events);
  assert.ok(r.events.some((e) => e.type === 'PASSIVE_TRIGGERED' && e.passiveId === 'last_rites'));
  assert.ok(r.events.some((e) => e.type === 'LEADER_CHANGED' && e.to === 'P2:1'));
  assert.equal(t.filter((x) => x === 'PARTY_WIPED').length, 1);
  assert.ok(t.indexOf('PARTY_WIPED') > t.lastIndexOf('UNIT_DEFEATED'));
  assert.equal(r.state.players.P2.wiped, true);
});
