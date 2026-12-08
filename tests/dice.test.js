// [4/10] 주사위 가중치 · 수정자 파이프라인
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SeededRNG } from '../src/core/SeededRNG.js';
import { rollDice, computeWeights, normalizeWeights, applyNumericPipeline, faceProbabilities } from '../src/core/DiceSystem.js';
import { started, mutate, dispatch } from './helpers.js';

const faces = [1, 2, 3, 4, 5, 6];
const freq = (opts, n = 20000, seed = 'dice') => {
  const rng = new SeededRNG(seed);
  const c = Object.fromEntries(faces.map((f) => [f, 0]));
  for (let i = 0; i < n; i++) c[rollDice(rng, { faces, ...opts }).raw]++;
  return Object.fromEntries(faces.map((f) => [f, c[f] / n]));
};

test('균등 가중치 ≈ 1/6', () => {
  const f = freq({ baseWeights: [1, 1, 1, 1, 1, 1] });
  for (const p of Object.values(f)) assert.ok(Math.abs(p - 1 / 6) < 0.015, `p=${p}`);
});

test('가중치 편향: 6 눈금 ×5 → P(6) ≈ 0.5', () => {
  const f = freq({ baseWeights: [1, 1, 1, 1, 1, 1], modifiers: [{ kind: 'weight', op: 'multiply', face: 6, value: 5 }] });
  assert.ok(Math.abs(f[6] - 0.5) < 0.02, `p6=${f[6]}`);
});

test('0 가중치 폴백: 합 0 이하 → 균등', () => {
  assert.deepEqual(normalizeWeights([0, 0, 0, 0, 0, 0], faces), { weights: [1, 1, 1, 1, 1, 1], fallback: true });
  const w = computeWeights(faces, [1, 1, 1, 1, 1, 1], [{ kind: 'weight', op: 'set', value: 0 }]);
  assert.equal(w.fallback, true);
  const r = rollDice(new SeededRNG(1), { faces, modifiers: [{ kind: 'weight', op: 'set', value: -3 }] });
  assert.equal(r.fallback, true);
  assert.ok(faces.includes(r.raw));
});

test('눈금 봉쇄 + 최소/최대 클램프', () => {
  const f = freq({ modifiers: [{ kind: 'weight', op: 'set', face: 1, value: 0 }, { kind: 'weight', op: 'clamp', min: 1, max: 4 }] }, 3000);
  assert.equal(f[1], 0);
  assert.equal(f[5] + f[6], 0);
  const p = faceProbabilities(faces, computeWeights(faces, null, [{ kind: 'weight', op: 'clamp', min: 3, max: 4 }]).weights);
  assert.deepEqual(p, { 1: 0, 2: 0, 3: 0.5, 4: 0.5, 5: 0, 6: 0 });
});

test('BEFORE_ROLL 고정 눈금 + 주사위 추가', () => {
  const r = rollDice(new SeededRNG(1), { faces, modifiers: [{ kind: 'fixedFace', op: 'set', value: 4 }, { kind: 'diceCount', op: 'add', value: 1 }] });
  assert.deepEqual(r.dice, [4, 4]);
  assert.equal(r.value, 8);
});

test('ON_ROLL 보정: 순서는 입력과 무관하게 set → multiply → add → clamp', () => {
  const mods = [
    { kind: 'value', op: 'clamp', max: 6 },
    { kind: 'value', op: 'add', value: 1 },
    { kind: 'value', op: 'multiply', value: 2 },
    { kind: 'value', op: 'set', value: 3 },
  ];
  assert.equal(applyNumericPipeline(1, mods).value, 6); // (3×2)+1=7 → clamp 6
  const r = rollDice(new SeededRNG(1), { faces, modifiers: [{ kind: 'fixedFace', op: 'set', value: 2 }, ...mods.slice(1)] });
  assert.equal(r.value, 7); // fixed 2 ×2 +1 (clamp 없음)
});

test('기본 클램프: 최소 이동력 0', () => {
  const r = rollDice(new SeededRNG(1), { faces, modifiers: [{ kind: 'fixedFace', op: 'set', value: 1 }, { kind: 'value', op: 'add', value: -3 }] });
  assert.equal(r.value, 0);
});

test('짝/홀 조건부 보정', () => {
  const even = [{ kind: 'value', op: 'add', value: 2, condition: 'even' }];
  const at = (v) => rollDice(new SeededRNG(1), { faces, modifiers: [{ kind: 'fixedFace', op: 'set', value: v }, ...even] }).value;
  assert.equal(at(4), 6);
  assert.equal(at(3), 3);
});

test('재굴림 예약: ifAtMost 이하면 1회 재굴림', () => {
  const rng = new SeededRNG('rr');
  let rerolled = 0;
  for (let i = 0; i < 200; i++) {
    const r = rollDice(rng, { faces, modifiers: [{ kind: 'reroll', ifAtMost: 2, times: 1 }] });
    if (r.trace.some((t) => t.kind === 'reroll')) rerolled++;
  }
  assert.ok(rerolled > 40 && rerolled < 100);
});

test('통합: 카드(BEFORE_ROLL 고정) + 패시브(ON_ROLL 홀수+1) 가 실제 이동에 반영', () => {
  let s = started({
    players: [
      { id: 'P1', party: { members: ['wind_scout'] }, deck: ['fate_die'] },
      { id: 'P2', party: { members: ['ember_sage'] }, deck: [] },
    ],
  });
  s = mutate(s, (x) => { x.players.P1.energy = 5; x.units['P1:0'].diceMods.push({ channel: 'MOVE', kind: 'fixedFace', op: 'set', value: 3, expires: 'ROLL' }); });
  const r = dispatch(s, { type: 'ROLL_DICE' });
  const rolled = r.events.find((e) => e.type === 'DICE_ROLLED');
  assert.equal(rolled.raw, 3);
  assert.equal(rolled.value, 4); // 순풍: 홀수 +1
  assert.ok(r.events.some((e) => e.type === 'PASSIVE_TRIGGERED' && e.passiveId === 'tailwind'));
  // 다음 굴림에는 ROLL 수정자가 남지 않음
  assert.equal(r.state.units['P1:0'].diceMods.filter((m) => m.expires === 'ROLL').length, 0);
});
