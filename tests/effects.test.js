// [7/10] 카드/어빌리티 · 선언형 효과 DSL
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeEffectsTx, drawCardsTx, canUseCard, tickStatusesTx, changeHpTx, applyStatusTx } from '../src/core/EffectResolver.js';
import { runTx } from '../src/core/GameState.js';
import { loadBundle, makeState, started, mutate, types, dispatch } from './helpers.js';

test('abilities.json: 카테고리 5종 모두 포함, 8종 이상', () => {
  const list = loadBundle().abilities.abilities;
  assert.ok(list.length >= 8);
  assert.deepEqual(new Set(list.map((a) => a.category)), new Set(['MOVE', 'COMBAT', 'DEBUFF', 'BUFF', 'UTILITY']));
  for (const a of list) for (const e of a.effects) assert.ok(typeof e.op === 'string' && typeof e.params === 'object');
});

test('덱 소진 → 버린 더미 자동 셔플 복구', () => {
  const s = mutate(makeState(), (x) => { x.players.P1.deck = ['insight']; x.players.P1.discard = ['gust', 'first_aid', 'blink']; });
  const r = runTx(s, (ctx) => drawCardsTx(ctx, 'P1', 3));
  assert.ok(types(r.events).includes('DECK_RESHUFFLED'));
  assert.equal(r.state.players.P1.hand.length, 3);
  assert.equal(r.state.players.P1.hand[0], 'insight');
  assert.equal(r.state.players.P1.discard.length, 0);
  assert.equal(r.state.players.P1.deck.length, 1);
});

test('핸드 상한(5장)에서 드로우 중단', () => {
  const s = mutate(makeState(), (x) => { x.players.P1.hand = ['a', 'b', 'c', 'd']; x.players.P1.deck = ['insight', 'gust']; });
  const r = runTx(s, (ctx) => drawCardsTx(ctx, 'P1', 2));
  assert.equal(r.state.players.P1.hand.length, 5);
  assert.ok(types(r.events).includes('HAND_FULL'));
});

test('다중 효과 순차 실행 (독침: 피해 → 독)', () => {
  let s = started({ deck: ['venom_dart'] });
  s = mutate(s, (x) => { x.players.P1.energy = 5; });
  const r = dispatch(s, { type: 'USE_CARD', payload: { cardId: 'venom_dart', targetId: 'P2:0' } });
  const resolved = r.events.filter((e) => e.type === 'EFFECT_RESOLVED');
  assert.deepEqual(resolved.map((e) => [e.index, e.op]), [[0, 'MODIFY_HP'], [1, 'APPLY_DEBUFF']]);
  const t = types(r.events);
  assert.ok(t.indexOf('UNIT_DAMAGED') < t.indexOf('STATUS_APPLIED'));
  assert.equal(r.state.units['P2:0'].hp, 9);
  assert.equal(r.state.players.P1.energy, 4); // cost 1
  assert.deepEqual(r.state.players.P1.discard, ['venom_dart']);
});

test('미지원 op / 잘못된 params → EFFECT_WARNING 후 다음 효과 계속', () => {
  const s = makeState();
  const r = runTx(s, (ctx) => executeEffectsTx(ctx, [
    { op: 'SUMMON_DRAGON', params: {} },
    { op: 'MODIFY_HP', params: { delta: 'lots' } },
    { op: 'APPLY_DEBUFF', params: { id: 'unknown_curse' } },
    null,
    { op: 'MODIFY_HP', params: { delta: -2 } },
  ], { sourceUnitId: 'P1:0', targetType: 'ENEMY_ONE', origin: 'test' }));
  const warns = r.events.filter((e) => e.type === 'EFFECT_WARNING');
  assert.deepEqual(warns.map((w) => w.reason), ['UNSUPPORTED_OP', 'INVALID_PARAMS', 'INVALID_PARAMS', 'UNSUPPORTED_OP']);
  assert.equal(r.state.units['P2:0'].hp, 8);
  assert.deepEqual(r.value.map((x) => x.ok), [false, false, false, false, true]);
});

test('사용 가능 여부 검증: 타이밍 / 에너지 / 턴당 제한', () => {
  let s = started({ deck: ['power_strike', 'fate_die', 'swift_boots', 'swift_boots'] });
  const opt = { userUnitId: 'P1:0' };
  assert.equal(canUseCard(s, 'P1', 'power_strike', 'PRE_MOVE', opt).reason, 'WRONG_TIMING');
  s = mutate(s, (x) => { x.players.P1.energy = 1; });
  assert.equal(canUseCard(s, 'P1', 'fate_die', 'PRE_MOVE', opt).reason, 'NOT_ENOUGH_ENERGY');
  assert.equal(canUseCard(s, 'P1', 'gust', 'PRE_MOVE', opt).reason, 'CARD_NOT_IN_HAND');
  s = mutate(s, (x) => { x.players.P1.energy = 9; x.turnCtx.cardsUsed = 2; });
  assert.equal(canUseCard(s, 'P1', 'swift_boots', 'PRE_MOVE', opt).reason, 'CARD_LIMIT');
  const r = dispatch(s, { type: 'USE_CARD', payload: { cardId: 'swift_boots' } });
  assert.equal(r.ok, false);
  assert.equal(r.state, s);
});

test('버프/디버프 수명: 상대 턴에 건 디버프는 소유자 턴 종료에 감소, 자기 턴 부여는 1회 면제', () => {
  const s = makeState(); // 활성 플레이어 P1
  const r = runTx(s, (ctx) => {
    applyStatusTx(ctx, 'P2:0', { id: 'poison', duration: 2 }); // 상대에게
    applyStatusTx(ctx, 'P1:0', { id: 'guard', duration: 1 }); // 자신에게 (fresh)
    tickStatusesTx(ctx, 'P1');
    tickStatusesTx(ctx, 'P2');
  });
  assert.equal(r.state.units['P1:0'].buffs[0].duration, 1); // 면제
  assert.equal(r.state.units['P2:0'].debuffs[0].duration, 1);
  const r2 = runTx(r.state, (ctx) => { tickStatusesTx(ctx, 'P1'); tickStatusesTx(ctx, 'P2'); });
  assert.equal(r2.state.units['P1:0'].buffs.length, 0);
  assert.equal(r2.state.units['P2:0'].debuffs.length, 0);
  assert.equal(r2.events.filter((e) => e.type === 'STATUS_EXPIRED').length, 2);
});

test('보호막: 피해 흡수 후 소진 시 제거', () => {
  const s = makeState();
  const r = runTx(s, (ctx) => {
    applyStatusTx(ctx, 'P1:0', { id: 'shield', amount: 4, duration: 2 });
    changeHpTx(ctx, 'P1:0', -3);
    changeHpTx(ctx, 'P1:0', -3);
  });
  assert.equal(r.state.units['P1:0'].hp, 14 - 2);
  assert.equal(r.state.units['P1:0'].buffs.length, 0);
});

test('PUSH_STEPS ± / TELEPORT_TO_TILE(범위 밖 → 최적 타일 폴백) / DISCARD_RANDOM_ENEMY_CARD', () => {
  let s = mutate(makeState(), (x) => {
    x.units['P2:0'].currentTileId = 9;
    x.units['P2:0'].moveHistory = [7, 8];
    x.players.P2.hand = ['gust', 'insight'];
  });
  const r = runTx(s, (ctx) => {
    executeEffectsTx(ctx, [{ op: 'PUSH_STEPS', params: { steps: -2 } }, { op: 'DISCARD_RANDOM_ENEMY_CARD', params: { count: 1 } }], { sourceUnitId: 'P1:0', targetType: 'ENEMY_ONE', origin: 't' });
    executeEffectsTx(ctx, [{ op: 'PUSH_STEPS', params: { steps: 3 } }], { sourceUnitId: 'P1:0', targetType: 'SELF', origin: 't' });
    executeEffectsTx(ctx, [{ op: 'TELEPORT_TO_TILE', params: { range: 4 } }], { sourceUnitId: 'P1:0', targetType: 'TILE', requestedTileId: 25, origin: 't' });
  });
  assert.equal(r.state.units['P2:0'].currentTileId, 7);
  assert.equal(r.state.players.P2.hand.length, 1);
  assert.equal(r.state.players.P2.discard.length, 1);
  // 0 → 1 → 2 → 3 (전진 3) → 범위 4 이내 GOAL 최근접 비-GOAL 타일 (3→4→5→6→7: 7번)
  assert.ok(types(r.events).includes('TARGET_FALLBACK'));
  assert.equal(r.state.units['P1:0'].currentTileId, 7);
});

test('전투 카드 흐름: 공격측 카드 창에서 분쇄 사용 → 방어 붕괴 시 기절', () => {
  let s = started({
    map: { mapId: 'm', name: 'm', startTileId: 0, goalTileId: 3, traps: {}, tiles: [
      { id: 0, x: 0, y: 0, type: 'START', next: [1] }, { id: 1, x: 1, y: 0, type: 'NORMAL', next: [2] },
      { id: 2, x: 2, y: 0, type: 'NORMAL', next: [3] }, { id: 3, x: 3, y: 0, type: 'GOAL', next: [] }] },
    players: [
      { id: 'P1', party: { members: ['ember_sage'] }, deck: ['shatter', 'shatter', 'shatter', 'shatter'] },
      { id: 'P2', party: { members: ['iron_warden'] }, deck: [] },
    ],
  });
  s = mutate(s, (x) => {
    x.units['P2:0'].currentTileId = 1;
    x.players.P1.energy = 5;
    x.units['P1:0'].diceMods.push({ channel: 'MOVE', kind: 'fixedFace', op: 'set', value: 1, expires: 'ROLL' });
    x.units['P1:0'].diceMods.push({ channel: 'ATTACK', kind: 'fixedFace', op: 'set', value: 5, expires: 'COMBAT' });
    x.units['P2:0'].diceMods.push({ channel: 'DEFENSE', kind: 'fixedFace', op: 'set', value: 1, expires: 'COMBAT' });
  });
  let r = dispatch(s, { type: 'ROLL_DICE' });
  assert.equal(r.state.phase, 'COMBAT');
  assert.equal(r.state.turnCtx.combat.pending.side, 'ATTACKER');
  r = dispatch(r.state, { type: 'USE_CARD', payload: { cardId: 'shatter' } });
  assert.ok(r.ok, JSON.stringify(r.events[0]));
  const t = types(r.events);
  assert.ok(t.includes('DEFENSE_BROKEN'));
  assert.ok(r.events.some((e) => e.type === 'STATUS_APPLIED' && e.statusId === 'stun' && e.unitId === 'P2:0'));
  assert.equal(r.state.phase, 'PRE_MOVE_ACTION'); // 전투 종료 → 턴 종료 → 다음 플레이어... P2 기절 → 스킵 → P1
  assert.equal(r.state.playerOrder[r.state.activePlayerIndex], 'P1');
});
