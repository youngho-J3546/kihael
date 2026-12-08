// [8/10] 봇 의사결정
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BotController } from '../src/ai/BotController.js';
import { started, mutate, dispatch } from './helpers.js';

// 0 START → 1 BRANCH[2,4] ; 2 TRAP(가시 2) → 3 → 9 GOAL (짧은 길) ; 4 HEAL(3) → 5 → 6 → 7 → 8 → 9 (긴 길)
const forkMap = {
  mapId: 'fork', name: 'fork', startTileId: 0, goalTileId: 9,
  traps: { spike: { damage: 2 } },
  tiles: [
    { id: 0, x: 0, y: 1, type: 'START', next: [1] },
    { id: 1, x: 1, y: 1, type: 'BRANCH', next: [2, 4] },
    { id: 2, x: 2, y: 0, type: 'TRAP', trap_id: 'spike', next: [3] },
    { id: 3, x: 3, y: 0, type: 'NORMAL', next: [9] },
    { id: 4, x: 2, y: 2, type: 'HEAL', value: 3, next: [5] },
    { id: 5, x: 3, y: 2, type: 'NORMAL', next: [6] },
    { id: 6, x: 4, y: 2, type: 'NORMAL', next: [7] },
    { id: 7, x: 5, y: 2, type: 'NORMAL', next: [8] },
    { id: 8, x: 6, y: 2, type: 'NORMAL', next: [9] },
    { id: 9, x: 7, y: 1, type: 'GOAL', next: [] },
  ],
};

function atBranch(hp) {
  let s = started({ map: forkMap });
  s = mutate(s, (x) => {
    x.units['P1:0'].hp = hp;
    x.units['P1:0'].diceMods.push({ channel: 'MOVE', kind: 'fixedFace', op: 'set', value: 2, expires: 'ROLL' });
  });
  const r = dispatch(s, { type: 'ROLL_DICE' });
  assert.equal(r.state.turnCtx.move.pending.kind, 'BRANCH_CHOICE');
  return r.state;
}

test('갈림길: RUSHER 는 함정이 있어도 지름길, CAUTIOUS 는 저HP 에서 회복 길', () => {
  const rusher = new BotController({ mode: 'RUSHER' }).decide(atBranch(14));
  assert.equal(rusher.type, 'CHOOSE_BRANCH');
  assert.equal(rusher.payload.tileId, 2);
  const cautious = new BotController({ mode: 'CAUTIOUS' }).decide(atBranch(4));
  assert.equal(cautious.payload.tileId, 4);
  assert.ok(cautious.debug[0].raw > cautious.debug[1].raw);
});

test('갈림길: HP 2 이하에서 치명적 함정이면 모든 성향이 회피', () => {
  for (const mode of ['RUSHER', 'BALANCED', 'AGGRESSIVE', 'CAUTIOUS']) {
    assert.equal(new BotController({ mode }).decide(atBranch(2)).payload.tileId, 4, mode);
  }
});

test('결정론: 같은 상태 → 같은 결정', () => {
  const s = atBranch(8);
  const a = new BotController({ mode: 'BALANCED', seed: 'x' }).decide(s);
  const b = new BotController({ mode: 'BALANCED', seed: 'x' }).decide(s);
  assert.deepEqual(a, b);
});

test('저HP → 회복 카드 우선 사용', () => {
  const s = mutate(started({ deck: ['first_aid', 'insight', 'gust'] }), (x) => {
    x.units['P1:0'].hp = 3;
    x.players.P1.energy = 3;
    x.players.P1.hand = ['insight', 'gust', 'first_aid'];
  });
  const a = new BotController({ mode: 'BALANCED' }).decide(s);
  assert.equal(a.type, 'USE_CARD');
  assert.equal(a.payload.cardId, 'first_aid');
});

test('이득 없는 카드 → PASS (주사위 굴림)', () => {
  const s = mutate(started({ deck: [] }), (x) => {
    x.players.P1.energy = 3;
    x.players.P1.hand = ['first_aid', 'barrier']; // 풀피에서 회복/보호막은 가치 낮음
  });
  const a = new BotController({ mode: 'CAUTIOUS' }).decide(s);
  assert.equal(a.type, 'ROLL_DICE');
});

test('결승점 코앞 → 이동 카드 사용', () => {
  const s = mutate(started({ deck: [] }), (x) => {
    x.units['P1:0'].currentTileId = 19; // GOAL 까지 3
    x.players.P1.energy = 3;
    x.players.P1.hand = ['fate_die', 'insight'];
  });
  const a = new BotController({ mode: 'RUSHER' }).decide(s);
  assert.equal(a.payload.cardId, 'fate_die');
});

test('전투 카드 창: 이득 없으면 PASS, 공격 카드 있으면 사용', () => {
  const base = mutate(started({ map: forkMap }), (x) => {
    x.units['P2:0'].currentTileId = 1;
    x.units['P1:0'].diceMods.push({ channel: 'MOVE', kind: 'fixedFace', op: 'set', value: 1, expires: 'ROLL' });
    x.players.P1.energy = 3;
  });
  const withCard = dispatch(mutate(base, (x) => { x.players.P1.hand = ['power_strike']; }), { type: 'ROLL_DICE' }).state;
  assert.equal(withCard.phase, 'COMBAT');
  const a = new BotController({ mode: 'AGGRESSIVE' }).decide(withCard);
  assert.equal(a.type, 'USE_CARD');
  const lowEnergy = mutate(withCard, (x) => { x.players.P1.hand = ['power_strike']; x.turnCtx.combat.pending.window = 'COMBAT_ATTACKER'; });
  const strict = new BotController({ mode: 'CAUTIOUS', overrides: { useThreshold: 99 } }).decide(lowEnergy);
  assert.equal(strict.type, 'PASS');
});
