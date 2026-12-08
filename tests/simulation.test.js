// [10/10] 헤드리스 봇 대전: 교착/무한루프/예외 없음
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../scripts/simulate.js';

test('봇 대전 200판(2인) + 60판(4인): 모두 정상 종료', () => {
  const two = runSimulation({ games: 200, players: 2, baseSeed: 't2' });
  assert.equal(two.errors, 0, JSON.stringify(two.samples));
  assert.equal(two.deadlocks, 0, JSON.stringify(two.samples));
  assert.equal(two.finished, 200);
  const four = runSimulation({ games: 60, players: 4, baseSeed: 't4' });
  assert.equal(four.errors + four.deadlocks, 0, JSON.stringify(four.samples));
});
