// 가중치 주사위 + 다중 수정자 파이프라인. 상태 객체를 모르는 순수 모듈.
//
// 수정자(modifier) 스키마:
//   { channel: 'MOVE'|'ATTACK'|'DEFENSE',
//     kind: 'weight'|'fixedFace'|'diceCount'|'reroll'|'immobile'|'value',
//     op: 'set'|'multiply'|'add'|'sub'|'clamp',
//     value?, face?, faces?, min?, max?, ifAtMost?, times?,
//     condition?: 'even'|'odd'|number[],   // value 수정자 전용: 원눈금 합 기준
//     priority?, expires?: 'ROLL'|'TURN_END'|'COMBAT', source? }
//
// 단계: BEFORE_ROLL(weight/fixedFace/diceCount/reroll/immobile) -> 샘플링 -> ON_ROLL(value)
// 같은 단계 안 적용 순서: set -> multiply -> add/sub -> clamp (기본 최소 0)

export const STAGE = Object.freeze({
  BEFORE_ROLL: 'BEFORE_ROLL',
  ON_ROLL: 'ON_ROLL',
  BEFORE_STEP: 'BEFORE_STEP',
  ON_PASS_THROUGH: 'ON_PASS_THROUGH',
  ON_ARRIVE: 'ON_ARRIVE',
});

export const CHANNEL = Object.freeze({ MOVE: 'MOVE', ATTACK: 'ATTACK', DEFENSE: 'DEFENSE' });
export const OP_ORDER = Object.freeze(['set', 'multiply', 'add', 'clamp']);
const OP_RANK = { set: 0, multiply: 1, add: 2, sub: 2, clamp: 3 };

export function sortModifiers(mods) {
  return mods
    .map((m, i) => ({ m, i }))
    .sort(
      (a, b) =>
        (OP_RANK[a.m.op] ?? 9) - (OP_RANK[b.m.op] ?? 9) ||
        (a.m.priority ?? 0) - (b.m.priority ?? 0) ||
        a.i - b.i,
    )
    .map((x) => x.m);
}

/** set -> multiply -> add -> clamp 순서로 수치에 수정자를 적용 */
export function applyNumericPipeline(base, mods, { round = Math.floor } = {}) {
  let v = base;
  const trace = [];
  for (const m of sortModifiers(mods)) {
    const before = v;
    switch (m.op) {
      case 'set': v = m.value; break;
      case 'multiply': v = round(v * m.value); break;
      case 'add': v += m.value; break;
      case 'sub': v -= m.value; break;
      case 'clamp':
        if (m.min != null) v = Math.max(m.min, v);
        if (m.max != null) v = Math.min(m.max, v);
        break;
      default:
        trace.push({ op: m.op, source: m.source ?? null, skipped: 'UNKNOWN_OP' });
        continue;
    }
    trace.push({ op: m.op, source: m.source ?? null, before, after: v });
  }
  return { value: v, trace };
}

/** 배열([w1..w6]) 또는 Record<face, w> 를 faces 정렬 배열로. 합이 0 이하이면 균등 폴백. */
export function normalizeWeights(weights, faces) {
  const raw = faces.map((f, i) => (Array.isArray(weights) ? weights[i] : weights?.[f]));
  const clean = raw.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sum = clean.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return { weights: faces.map(() => 1), fallback: true };
  return { weights: clean, fallback: false };
}

/** BEFORE_ROLL 가중치 수정자 적용. face/faces 미지정이면 전 눈금 대상. clamp 는 min/max 밖 눈금을 0 으로 봉쇄. */
export function computeWeights(faces, baseWeights, weightMods = []) {
  let w = normalizeWeights(baseWeights ?? faces.map(() => 1), faces).weights.slice();
  const trace = [];
  for (const m of sortModifiers(weightMods)) {
    const hits = (f) => (m.faces ? m.faces.includes(f) : m.face != null ? m.face === f : true);
    const before = w.slice();
    faces.forEach((f, i) => {
      if (m.op === 'clamp') {
        if ((m.min != null && f < m.min) || (m.max != null && f > m.max)) w[i] = 0;
        return;
      }
      if (!hits(f)) return;
      if (m.op === 'set') w[i] = m.value;
      else if (m.op === 'multiply') w[i] *= m.value;
      else if (m.op === 'add') w[i] += m.value;
      else if (m.op === 'sub') w[i] -= m.value;
    });
    w = w.map((x) => (Number.isFinite(x) ? Math.max(0, x) : 0));
    trace.push({ kind: 'weight', op: m.op, source: m.source ?? null, before, after: w.slice() });
  }
  const norm = normalizeWeights(w, faces);
  return { weights: norm.weights, fallback: norm.fallback, trace };
}

/** 누적합(CDF) 샘플링 */
export function sampleFace(rng, faces, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng.nextFloat() * total;
  for (let i = 0; i < faces.length; i++) {
    r -= weights[i];
    if (r < 0) return faces[i];
  }
  for (let i = faces.length - 1; i >= 0; i--) if (weights[i] > 0) return faces[i];
  return faces[faces.length - 1];
}

export function faceProbabilities(faces, weights) {
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  return Object.fromEntries(faces.map((f, i) => [f, weights[i] / total]));
}

export function matchesCondition(cond, raw) {
  if (cond == null) return true;
  if (cond === 'even') return raw % 2 === 0;
  if (cond === 'odd') return Math.abs(raw % 2) === 1;
  if (Array.isArray(cond)) return cond.includes(raw);
  return false;
}

/**
 * 주사위 한 번 굴림의 전체 파이프라인.
 * @returns {{ immobile, dice, raw, value, diceCount, fixed, weights, fallback, trace }}
 */
export function rollDice(rng, {
  faces = [1, 2, 3, 4, 5, 6],
  baseWeights,
  modifiers = [],
  minValue = 0,
  maxValue = null,
  maxDiceCount = 3,
} = {}) {
  const byKind = (k) => modifiers.filter((m) => m.kind === k);

  // BEFORE_ROLL: 이동 불가
  const immobile = byKind('immobile');
  if (immobile.length) {
    return {
      immobile: true, dice: [], raw: 0, value: 0, diceCount: 0, fixed: null,
      weights: null, fallback: false,
      trace: immobile.map((m) => ({ kind: 'immobile', source: m.source ?? null })),
    };
  }

  // BEFORE_ROLL: 가중치 / 주사위 개수 / 고정 눈금 / 재굴림 예약
  const { weights, fallback, trace } = computeWeights(faces, baseWeights, byKind('weight'));
  const countRes = applyNumericPipeline(1, byKind('diceCount'));
  const diceCount = Math.max(0, Math.min(maxDiceCount, Math.trunc(countRes.value)));
  const fixedMods = sortModifiers(byKind('fixedFace'));
  const fixed = fixedMods.length ? fixedMods[fixedMods.length - 1].value : null;
  const rerolls = byKind('reroll');
  let rerollBudget = rerolls.reduce((a, m) => a + (m.times ?? 1), 0);
  const rerollThreshold = rerolls.reduce((a, m) => Math.max(a, m.ifAtMost ?? 0), 0);

  const dice = [];
  for (let k = 0; k < diceCount; k++) {
    let f = fixed ?? sampleFace(rng, faces, weights);
    while (fixed == null && rerollBudget > 0 && f <= rerollThreshold) {
      rerollBudget--;
      const nf = sampleFace(rng, faces, weights);
      trace.push({ kind: 'reroll', from: f, to: nf });
      f = nf;
    }
    dice.push(f);
  }
  const raw = dice.reduce((a, b) => a + b, 0);

  // ON_ROLL: 눈금 보정 (짝/홀 조건 포함) -> 기본 클램프
  const valueMods = byKind('value').filter((m) => matchesCondition(m.condition, raw));
  const pipe = applyNumericPipeline(raw, valueMods);
  let value = Math.trunc(pipe.value);
  value = Math.max(minValue, value);
  if (maxValue != null) value = Math.min(maxValue, value);

  return { immobile: false, dice, raw, value, diceCount, fixed, weights, fallback, trace: [...trace, ...pipe.trace] };
}
