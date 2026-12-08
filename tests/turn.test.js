// [2/10] 턴 상태 머신 · 예외 처리
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { started, fixMove, mutate, types, lineMap, dispatch, PHASE } from './helpers.js';
import { getAllowedActions } from '../src/core/TurnManager.js';

test('START_MATCH → 첫 플레이어 PRE_MOVE_ACTION 대기, 시작 핸드 드로우', () => {
  const s = started({ deck: ['insight', 'insight', 'insight', 'insight'] });
  assert.equal(s.phase, PHASE.PRE_MOVE_ACTION);
  assert.equal(s.playerOrder[s.activePlayerIndex], 'P1');
  assert.equal(s.players.P1.hand.length, 4); // 시작 3 + 턴 드로우 1
});

test('잘못된 상태 전이: 상태 불변 + INVALID_TRANSITION 이벤트', () => {
  const s = started();
  const r = dispatch(s, { type: 'CHOOSE_BRANCH', payload: { tileId: 1 } });
  assert.equal(r.ok, false);
  assert.equal(r.state, s); // 같은 참조 = 변경 없음
  assert.equal(r.events[0].type, 'INVALID_TRANSITION');
  const r2 = dispatch(s, { type: 'START_MATCH' });
  assert.equal(r2.events[0].type, 'INVALID_TRANSITION');
});

test('차례가 아닌 플레이어 입력 차단', () => {
  const s = started();
  const r = dispatch(s, { type: 'ROLL_DICE', playerId: 'P2' });
  assert.equal(r.ok, false);
  assert.equal(r.events[0].type, 'INVALID_ACTION');
  assert.equal(r.state, s);
});

test('빙결: DICE_ROLL·MOVING 건너뛰고 TURN_END → 다음 플레이어, 빙결은 턴 종료 시 소멸', () => {
  let s = started();
  s = mutate(s, (x) => { x.units['P1:0'].debuffs.push({ id: 'freeze', duration: 1, fresh: false }); });
  const r = dispatch(s, { type: 'ROLL_DICE' });
  assert.ok(r.ok);
  const t = types(r.events);
  assert.ok(t.includes('MOVE_SKIPPED'));
  assert.ok(!t.includes('DICE_ROLLED'));
  assert.ok(!t.includes('MOVE_STARTED'));
  assert.equal(r.state.units['P1:0'].currentTileId, 0);
  assert.equal(r.state.units['P1:0'].debuffs.length, 0);
  assert.equal(r.state.playerOrder[r.state.activePlayerIndex], 'P2');
  assert.equal(r.state.phase, PHASE.PRE_MOVE_ACTION);
});

test('기절: TURN_START 에서 바로 TURN_END (카드 사용 기회 없음)', () => {
  let s = started();
  // P1 턴을 정상 종료시키고, P2 에게 기절을 건 뒤 P2 턴이 스킵되는지 확인
  s = mutate(fixMove(s, 'P1:0', 1), (x) => { x.units['P2:0'].debuffs.push({ id: 'stun', duration: 1, fresh: false }); });
  const r = dispatch(s, { type: 'ROLL_DICE' });
  const t = types(r.events);
  assert.ok(t.includes('TURN_SKIPPED'));
  assert.equal(r.state.playerOrder[r.state.activePlayerIndex], 'P1'); // P2 스킵 후 다시 P1
  assert.equal(r.state.turn, 2);
});

test('결승점: 남은 이동력이 있어도 GOAL 에서 즉시 승리 (잔여 이동 중단)', () => {
  let s = started({ map: lineMap(8) });
  s = mutate(s, (x) => { x.units['P1:0'].currentTileId = 5; });
  s = fixMove(s, 'P1:0', 6);
  const r = dispatch(s, { type: 'ROLL_DICE' });
  assert.equal(r.state.phase, PHASE.MATCH_END);
  assert.equal(r.state.result.type, 'RACE');
  assert.equal(r.state.result.winnerId, 'P1');
  assert.equal(r.state.units['P1:0'].currentTileId, 7);
  const steps = r.events.filter((e) => e.type === 'UNIT_STEP');
  assert.equal(steps.length, 2); // 6 중 2칸만 이동
  assert.ok(!types(r.events).includes('TILE_EVENT'));
});

test('사망자 제외: 지나치기 조우 대상에서 HP 0 유닛 제외', () => {
  let s = started({
    map: lineMap(10),
    players: [
      { id: 'P1', party: { members: ['iron_warden'] }, deck: [] },
      { id: 'P2', party: { members: ['ember_sage', 'mist_runner'] }, deck: [] },
    ],
  });
  s = mutate(s, (x) => {
    x.units['P2:0'].currentTileId = 2; // 살아있음
    x.units['P2:1'].currentTileId = 3; x.units['P2:1'].hp = 0; x.units['P2:1'].alive = false; // 사망
  });
  s = fixMove(s, 'P1:0', 4);
  let r = dispatch(s, { type: 'ROLL_DICE' });
  assert.equal(r.state.turnCtx.move.pending.kind, 'PASS_ENCOUNTER');
  assert.deepEqual(r.state.turnCtx.move.pending.targets, ['P2:0']);
  r = dispatch(r.state, { type: 'RESOLVE_ENCOUNTER', payload: { engage: false } });
  // 3번 타일(사망자)에서는 조우 없음 → 4번 도착
  assert.equal(r.state.units['P1:0'].currentTileId, 4);
  assert.ok(!r.events.some((e) => e.type === 'PASS_ENCOUNTER_AVAILABLE'));
});

test('사망자 제외: 죽은 대상 지정 카드 → 생존 적으로 폴백', () => {
  let s = started({
    players: [
      { id: 'P1', party: { members: ['iron_warden'] }, deck: ['fire_bolt'] },
      { id: 'P2', party: { members: ['ember_sage', 'mist_runner'] }, deck: [] },
    ],
  });
  s = mutate(s, (x) => { x.units['P2:0'].hp = 0; x.units['P2:0'].alive = false; x.players.P1.energy = 5; });
  const r = dispatch(s, { type: 'USE_CARD', payload: { cardId: 'fire_bolt', targetId: 'P2:0' } });
  assert.ok(r.ok);
  assert.ok(types(r.events).includes('TARGET_FALLBACK'));
  assert.equal(r.state.units['P2:1'].hp, 9 - 3);
});

test('파티 전멸 → PARTY_WIPED → MATCH_END(ANNIHILATION)', () => {
  let s = started({ deck: ['fire_bolt'] });
  s = mutate(s, (x) => { x.units['P2:0'].hp = 2; x.players.P1.energy = 5; });
  const r = dispatch(s, { type: 'USE_CARD', payload: { cardId: 'fire_bolt', targetId: 'P2:0' } });
  const t = types(r.events);
  assert.ok(t.includes('PARTY_WIPED'));
  assert.equal(r.state.phase, PHASE.MATCH_END);
  assert.equal(r.state.result.type, 'ANNIHILATION');
  assert.equal(r.state.result.winnerId, 'P1');
});

test('턴 제한 판정승: 결승점 거리 우선', () => {
  let s = started({ map: lineMap(12), rules: { maxTurns: 1 } });
  s = fixMove(s, 'P1:0', 4);
  s = dispatch(s, { type: 'ROLL_DICE' }).state; // P1 → 4
  s = fixMove(s, 'P2:0', 2);
  const r = dispatch(s, { type: 'ROLL_DICE' }); // P2 → 2, 라운드 종료
  assert.equal(r.state.phase, PHASE.MATCH_END);
  assert.equal(r.state.result.type, 'TURN_LIMIT');
  assert.equal(r.state.result.winnerId, 'P1');
  assert.equal(r.state.result.standings[0].distance, 7);
});

test('getAllowedActions: 페이즈별 허용 액션', () => {
  const s = started();
  assert.deepEqual(getAllowedActions(s), ['SELECT_UNIT', 'USE_CARD', 'ROLL_DICE', 'PASS']);
});

test('후공 보정(turnOrderCompensation): 후공 플레이어는 에너지·출발 칸 보너스', () => {
  const s = started({ rules: { turnOrderCompensation: { energyPerSeat: 1, maxEnergyBonus: 2, stepsPerSeat: 1, maxStepBonus: 3 } } });
  const ev = s.players.P1.energy; // 선공: 시작 + 첫 턴 충전
  assert.equal(s.playerOrder[s.activePlayerIndex], 'P1');
  assert.equal(s.units['P1:0'].currentTileId, s.map.startTileId);
  assert.notEqual(s.units['P2:0'].currentTileId, s.map.startTileId);
  assert.equal(s.map.distanceToGoal[s.units['P2:0'].currentTileId], s.map.distanceToGoal[s.map.startTileId] - 1);
  const base = s.rules.energy.start;
  assert.equal(s.players.P2.energy, base + 1);
  assert.ok(ev >= base);
});
