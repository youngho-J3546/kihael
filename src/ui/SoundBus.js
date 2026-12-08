// 사운드 이벤트 버스 + Web Audio 신스. 오디오 파일 없이 sfxKey 만 발행/구독한다.
export const SFX = Object.freeze({
  DICE_ROLL: 'SFX_DICE_ROLL', STEP_MOVE: 'SFX_STEP_MOVE', BRANCH_OPEN: 'SFX_BRANCH_OPEN', CARD_PLAY: 'SFX_CARD_PLAY',
  HEAL: 'SFX_HEAL', TRAP_HIT: 'SFX_TRAP_HIT', COMBAT_HIT: 'SFX_COMBAT_HIT', CRIT_HIT: 'SFX_CRIT_HIT',
  DEFEAT: 'SFX_DEFEAT', VICTORY: 'SFX_VICTORY',
});

export class SoundBus {
  constructor({ enabled = true } = {}) {
    this.enabled = enabled;
    this.listeners = new Set();
    this.history = [];
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(sfxKey, event = null) {
    this.history.push(sfxKey);
    if (this.history.length > 200) this.history.shift();
    if (!this.enabled || !sfxKey) return;
    for (const fn of this.listeners) fn(sfxKey, event);
  }
}

// 각 키의 신스 패턴: [주파수, 길이(s), 파형, 끝 주파수?, 시작 지연(s)?]
const PATTERNS = {
  SFX_DICE_ROLL: [[300, 0.04, 'square'], [420, 0.04, 'square', null, 0.06], [360, 0.04, 'square', null, 0.12], [520, 0.05, 'square', null, 0.18]],
  SFX_STEP_MOVE: [[520, 0.05, 'triangle', 640]],
  SFX_BRANCH_OPEN: [[440, 0.08, 'sine'], [660, 0.1, 'sine', null, 0.08]],
  SFX_CARD_PLAY: [[700, 0.12, 'sawtooth', 1200]],
  SFX_HEAL: [[523, 0.1, 'sine'], [659, 0.1, 'sine', null, 0.1], [784, 0.15, 'sine', null, 0.2]],
  SFX_TRAP_HIT: [[200, 0.2, 'sawtooth', 80]],
  SFX_COMBAT_HIT: [[160, 0.12, 'square', 60]],
  SFX_CRIT_HIT: [[900, 0.06, 'square'], [140, 0.25, 'sawtooth', 40, 0.05]],
  SFX_DEFEAT: [[392, 0.18, 'triangle'], [330, 0.18, 'triangle', null, 0.18], [262, 0.35, 'triangle', null, 0.36]],
  SFX_VICTORY: [[523, 0.12, 'square'], [659, 0.12, 'square', null, 0.12], [784, 0.12, 'square', null, 0.24], [1047, 0.4, 'square', null, 0.36]],
};

/** 브라우저 전용: 버스에 Web Audio 신스를 연결. 첫 사용자 제스처 이후 AudioContext 생성 */
export function attachWebAudioSynth(bus, { volume = 0.08 } = {}) {
  let ac = null;
  const ensure = () => {
    if (!ac && typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) {
      ac = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (ac?.state === 'suspended') ac.resume();
    return ac;
  };
  if (typeof window !== 'undefined') window.addEventListener('pointerdown', ensure, { once: true });
  return bus.on((key) => {
    const ctx = ac;
    if (!ctx || ctx.state !== 'running') return;
    for (const [f, dur, type, to, delay = 0] of PATTERNS[key] ?? []) {
      const t = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(f, t);
      if (to) osc.frequency.exponentialRampToValueAtTime(to, t + dur);
      g.gain.setValueAtTime(volume, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    }
  });
}
