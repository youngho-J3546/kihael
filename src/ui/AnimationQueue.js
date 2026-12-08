// 코어 이벤트 로그를 순차 재생하는 큐. DOM 비의존 (scheduler 주입으로 테스트 가능).
// - 각 이벤트: timings[type] = { durationMs, sfxKey } (sfxKey 는 함수 가능)
// - speed 1x/2x: 실제 대기 = durationMs / speed
// - 재생 중에는 locked=true (입력 잠금). 큐가 비면 unlock + onIdle
import { SFX } from './SoundBus.js';

export const EVENT_TIMINGS = Object.freeze({
  MATCH_STARTED: { durationMs: 400 },
  FIRST_PLAYER_DECIDED: { durationMs: 500 },
  TURN_ORDER_COMPENSATION: { durationMs: 500 },
  TURN_STARTED: { durationMs: 500 },
  CARDS_DRAWN: { durationMs: 200 },
  CARD_USED: { durationMs: 650, sfxKey: SFX.CARD_PLAY },
  DICE_ROLLED: { durationMs: 1000, sfxKey: SFX.DICE_ROLL },
  UNIT_STEP: { durationMs: 260, sfxKey: SFX.STEP_MOVE },
  BRANCH_CHOICE_REQUIRED: { durationMs: 250, sfxKey: SFX.BRANCH_OPEN },
  PASS_ENCOUNTER_AVAILABLE: { durationMs: 250, sfxKey: SFX.BRANCH_OPEN },
  UNIT_WARPED: { durationMs: 500, sfxKey: SFX.CARD_PLAY },
  UNIT_PUSHED: { durationMs: 450, sfxKey: SFX.TRAP_HIT },
  UNIT_ADVANCED: { durationMs: 450, sfxKey: SFX.STEP_MOVE },
  TRAP_TRIGGERED: { durationMs: 450, sfxKey: SFX.TRAP_HIT },
  UNIT_HEALED: { durationMs: 420, sfxKey: SFX.HEAL },
  UNIT_DAMAGED: { durationMs: 420, sfxKey: (e) => (e.source === 'COMBAT' ? null : SFX.TRAP_HIT) },
  STATUS_APPLIED: { durationMs: 300 },
  COMBAT_START: { durationMs: 800 },
  COMBAT_DICE_ROLLED: { durationMs: 1000, sfxKey: SFX.DICE_ROLL },
  COMBAT_DAMAGE_CALC: { durationMs: 1200, sfxKey: (e) => (e.crit ? SFX.CRIT_HIT : e.damage > 0 ? SFX.COMBAT_HIT : null) },
  MONSTER_DAMAGED: { durationMs: 200 },
  UNIT_DEFEATED: { durationMs: 700, sfxKey: SFX.DEFEAT },
  MONSTER_DEFEATED: { durationMs: 500, sfxKey: SFX.DEFEAT },
  COMBAT_END: { durationMs: 600 },
  GOAL_REACHED: { durationMs: 600 },
  MATCH_ENDED: { durationMs: 1200, sfxKey: SFX.VICTORY },
});

export class AnimationQueue {
  constructor({
    timings = EVENT_TIMINGS,
    scheduler = globalThis,
    speed = 1,
    onEvent = () => {},
    onLockChange = () => {},
    onIdle = () => {},
    soundBus = null,
  } = {}) {
    Object.assign(this, { timings, scheduler, onEvent, onLockChange, onIdle, soundBus });
    this.speed = speed;
    this.queue = [];
    this.playing = false;
    this.timer = null;
    this.played = [];
    this.idleWaiters = [];
  }

  get locked() { return this.playing; }
  get pending() { return this.queue.length; }

  setSpeed(mult) {
    if (![1, 2].includes(mult)) throw new RangeError('speed must be 1 or 2');
    this.speed = mult;
  }

  durationOf(e) {
    return Math.round((this.timings[e.type]?.durationMs ?? 0) / this.speed);
  }

  enqueue(events) {
    const list = (Array.isArray(events) ? events : [events]).filter((e) => e && !e.rejected);
    if (!list.length) return;
    this.queue.push(...list);
    if (!this.playing) {
      this.playing = true;
      this.onLockChange(true);
      this._next();
    }
  }

  _play(e, durationMs) {
    const spec = this.timings[e.type];
    const key = typeof spec?.sfxKey === 'function' ? spec.sfxKey(e) : spec?.sfxKey;
    if (key && this.soundBus) this.soundBus.emit(key, e);
    this.played.push({ type: e.type, durationMs, sfxKey: key ?? null });
    this.onEvent(e, { durationMs, sfxKey: key ?? null, speed: this.speed });
  }

  _next() {
    this.timer = null;
    // 0ms 이벤트는 같은 틱에 묶어서 처리
    while (this.queue.length) {
      const e = this.queue.shift();
      const d = this.durationOf(e);
      this._play(e, d);
      if (d > 0) {
        this.timer = this.scheduler.setTimeout(() => this._next(), d);
        return;
      }
    }
    this.playing = false;
    this.onLockChange(false);
    this.onIdle();
    const w = this.idleWaiters.splice(0);
    w.forEach((fn) => fn());
  }

  /** 남은 이벤트를 즉시 소비 (연출 스킵) */
  skipAll() {
    if (!this.playing) return;
    if (this.timer) this.scheduler.clearTimeout(this.timer);
    while (this.queue.length) this._play(this.queue.shift(), 0);
    this._next();
  }

  whenIdle() {
    return this.playing ? new Promise((r) => this.idleWaiters.push(r)) : Promise.resolve();
  }
}

/** 테스트/헤드리스용 가짜 스케줄러 */
export class ManualScheduler {
  constructor() { this.now = 0; this.tasks = []; this.seq = 0; }
  setTimeout(fn, ms) { const id = ++this.seq; this.tasks.push({ id, at: this.now + ms, fn }); return id; }
  clearTimeout(id) { this.tasks = this.tasks.filter((t) => t.id !== id); }
  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      this.tasks.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = this.tasks[0];
      if (!t || t.at > end) break;
      this.tasks.shift();
      this.now = t.at;
      t.fn();
    }
    this.now = end;
  }
}
