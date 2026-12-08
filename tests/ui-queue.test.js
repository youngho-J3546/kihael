// [9/10] 애니메이션 큐: 순차 재생 · 1x/2x 속도 · 입력 잠금 · 사운드 트리거
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnimationQueue, ManualScheduler, EVENT_TIMINGS } from '../src/ui/AnimationQueue.js';
import { SoundBus, SFX } from '../src/ui/SoundBus.js';
import { ViewModel } from '../src/ui/ViewModel.js';
import { started, fixMove, dispatch } from './helpers.js';

const ev = (type, extra = {}) => ({ type, ...extra });

function setup(speed = 1) {
  const clock = new ManualScheduler();
  const played = [];
  const locks = [];
  let idle = 0;
  const bus = new SoundBus();
  const q = new AnimationQueue({
    scheduler: clock, speed, soundBus: bus,
    onEvent: (e, info) => played.push([clock.now, e.type, info.durationMs]),
    onLockChange: (l) => locks.push(l),
    onIdle: () => idle++,
  });
  return { clock, played, locks, q, bus, idle: () => idle };
}

test('순차 재생: 이전 이벤트 duration 이 지나야 다음 이벤트', () => {
  const { clock, played, q } = setup(1);
  q.enqueue([ev('DICE_ROLLED'), ev('UNIT_STEP'), ev('UNIT_STEP')]);
  assert.deepEqual(played.map((p) => p[1]), ['DICE_ROLLED']);
  clock.advance(999);
  assert.equal(played.length, 1);
  clock.advance(1);
  assert.equal(played.length, 2);
  clock.advance(260);
  assert.deepEqual(played.map((p) => p[0]), [0, 1000, 1260]);
});

test('2x 속도: 모든 대기 시간 절반', () => {
  const { clock, played, q } = setup(2);
  q.enqueue([ev('DICE_ROLLED'), ev('UNIT_STEP'), ev('COMBAT_DAMAGE_CALC', { damage: 3 })]);
  clock.advance(10000);
  assert.deepEqual(played.map((p) => [p[0], p[2]]), [[0, 500], [500, 130], [630, 600]]);
  assert.throws(() => setup().q.setSpeed(3));
});

test('입력 잠금: 재생 중 locked=true, 큐 소진 시 해제 + onIdle 1회', async () => {
  const { clock, q, locks, idle } = setup(1);
  q.enqueue([ev('UNIT_STEP'), ev('UNIT_STEP')]);
  assert.equal(q.locked, true);
  q.enqueue([ev('UNIT_STEP')]); // 재생 중 추가 → 뒤에 이어 붙음
  clock.advance(260 * 2);
  assert.equal(q.locked, true);
  const waiting = q.whenIdle();
  clock.advance(260);
  assert.equal(q.locked, false);
  await waiting;
  assert.deepEqual(locks, [true, false]);
  assert.equal(idle(), 1);
});

test('0ms 이벤트는 같은 틱에 묶어서 처리, 거부 이벤트는 무시', () => {
  const { played, q } = setup(1);
  q.enqueue([ev('PHASE_CHANGED'), ev('ACTION_ACCEPTED'), ev('INVALID_TRANSITION', { rejected: true })]);
  assert.equal(played.length, 2);
  assert.equal(q.locked, false);
});

test('skipAll: 남은 이벤트 즉시 소비 후 잠금 해제', () => {
  const { clock, played, q } = setup(1);
  q.enqueue([ev('DICE_ROLLED'), ev('UNIT_STEP'), ev('MATCH_ENDED', { result: {} })]);
  q.skipAll();
  assert.equal(played.length, 3);
  assert.equal(q.locked, false);
  clock.advance(5000);
  assert.equal(played.length, 3); // 예약된 타이머가 다시 돌지 않음
});

test('사운드 트리거 매핑 (크리티컬/일반 히트 구분, 음소거)', () => {
  const { clock, q, bus } = setup(2);
  const heard = [];
  bus.on((k) => heard.push(k));
  q.enqueue([
    ev('DICE_ROLLED'), ev('UNIT_STEP'), ev('BRANCH_CHOICE_REQUIRED'), ev('CARD_USED'), ev('UNIT_HEALED'), ev('TRAP_TRIGGERED'),
    ev('COMBAT_DAMAGE_CALC', { damage: 2, crit: false }), ev('COMBAT_DAMAGE_CALC', { damage: 5, crit: true }), ev('UNIT_DEFEATED'), ev('MATCH_ENDED'),
  ]);
  clock.advance(60000);
  assert.deepEqual(heard, Object.values(SFX));
  bus.enabled = false;
  q.enqueue([ev('DICE_ROLLED')]);
  assert.equal(heard.length, 10);
});

test('시나리오: 실제 코어 이벤트 재생 중 뷰모델이 칸 단위로 전진', () => {
  let s = fixMove(started(), 'P1:0', 3);
  const vm = new ViewModel(s);
  const r = dispatch(s, { type: 'ROLL_DICE' });
  const clock = new ManualScheduler();
  const trail = [];
  const q = new AnimationQueue({ scheduler: clock, onEvent: (e) => { vm.apply(e); if (e.type === 'UNIT_STEP') trail.push(vm.units['P1:0'].tileId); } });
  q.enqueue(r.events);
  assert.equal(vm.units['P1:0'].tileId, 0);
  clock.advance(60000);
  assert.deepEqual(trail, [1, 2, 3]);
  assert.ok(EVENT_TIMINGS.UNIT_STEP.durationMs > 0);
});
