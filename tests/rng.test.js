import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SeededRNG, nextFloat, hashSeed } from '../src/core/SeededRNG.js';
import { dispatch } from '../src/core/TurnManager.js';
import { makeState } from './helpers.js';

test('같은 시드 → 같은 수열, 다른 시드 → 다른 수열', () => {
  const a = new SeededRNG('seed-1');
  const b = new SeededRNG('seed-1');
  const c = new SeededRNG('seed-2');
  const sa = Array.from({ length: 20 }, () => a.nextInt(1, 6));
  assert.deepEqual(sa, Array.from({ length: 20 }, () => b.nextInt(1, 6)));
  assert.notDeepEqual(sa, Array.from({ length: 20 }, () => c.nextInt(1, 6)));
});

test('순수 함수 버전과 클래스 버전이 동일 스트림', () => {
  const r = new SeededRNG(42);
  let st = 42;
  for (let i = 0; i < 10; i++) {
    const p = nextFloat(st);
    st = p.state;
    assert.equal(r.nextFloat(), p.value);
  }
  assert.equal(typeof hashSeed('abc'), 'number');
});

test('같은 시드 + 같은 액션 → 같은 주사위 결과 (리플레이)', () => {
  const play = () => {
    let s = makeState({ seed: 'replay' });
    const rolls = [];
    s = dispatch(s, { type: 'START_MATCH' }).state;
    for (let i = 0; i < 4 && s.phase === 'PRE_MOVE_ACTION'; i++) {
      const r = dispatch(s, { type: 'ROLL_DICE' });
      rolls.push(r.events.find((e) => e.type === 'DICE_ROLLED')?.value);
      s = r.state;
      while (s.phase === 'MOVING') s = dispatch(s, s.turnCtx.move.pending.kind === 'BRANCH_CHOICE' ? { type: 'CHOOSE_BRANCH', payload: {} } : { type: 'RESOLVE_ENCOUNTER', payload: {} }).state;
      while (s.phase === 'COMBAT') s = dispatch(s, { type: 'PASS' }).state;
    }
    return rolls;
  };
  assert.deepEqual(play(), play());
});
