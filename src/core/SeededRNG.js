// 결정론적 난수 (mulberry32). 상태는 uint32 하나뿐이라 GameState.rngState 에 그대로 저장된다.
// 같은 시드 + 같은 액션 순서 => 같은 주사위 결과 (리플레이/온라인 동기화 기반).

/** 문자열/숫자 시드를 uint32 로 해시 (FNV-1a) */
export function hashSeed(seed) {
  const str = String(seed ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 순수 함수 버전: (state) -> { value: [0,1), state } */
export function nextFloat(state) {
  const s = (state + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, state: s };
}

/** 순수 함수 버전: [min, max] 정수 */
export function nextInt(state, min, max) {
  if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
    throw new RangeError(`nextInt: invalid range [${min}, ${max}]`);
  }
  const r = nextFloat(state);
  return { value: min + Math.floor(r.value * (max - min + 1)), state: r.state };
}

/** 편의용 래퍼. 코어 트랜잭션 안에서 ctx.rng 로 쓰이고, 커밋 시 state 가 GameState 로 되돌아간다. */
export class SeededRNG {
  constructor(seed = 0) {
    this.state = Number.isInteger(seed) ? seed >>> 0 : hashSeed(seed);
  }

  static fromState(state) {
    const r = new SeededRNG(0);
    r.state = state >>> 0;
    return r;
  }

  nextFloat() {
    const r = nextFloat(this.state);
    this.state = r.state;
    return r.value;
  }

  nextInt(min, max) {
    const r = nextInt(this.state, min, max);
    this.state = r.state;
    return r.value;
  }

  chance(p) {
    return this.nextFloat() < p;
  }

  pick(arr) {
    return arr.length ? arr[this.nextInt(0, arr.length - 1)] : undefined;
  }

  shuffle(arr) {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.nextInt(0, i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
}
