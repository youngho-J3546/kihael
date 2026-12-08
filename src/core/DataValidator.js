// 통합 데이터 스키마 검증기: rules / characters(+passives) / abilities / monsters / maps
// validateGameData(bundle) -> { ok, errors:[{file,path,message}], warnings:[...] }

import { analyzeMap } from './MapGraph.js';
import { HOOKS } from './CharacterSystem.js';
import { CATEGORIES, TIMINGS, TARGET_TYPES, SUPPORTED_OPS } from './EffectResolver.js';

const DEFAULT_ELEMENTS = ['FIRE', 'WATER', 'WIND', 'EARTH', 'NEUTRAL'];

class Report {
  constructor() { this.errors = []; this.warnings = []; }
  err(file, path, message) { this.errors.push({ file, path, message }); }
  warn(file, path, message) { this.warnings.push({ file, path, message }); }
}

const isStr = (v) => typeof v === 'string' && v.length > 0;
function checkNum(r, file, path, v, { integer = false, min = -Infinity, max = Infinity, required = true } = {}) {
  if (v == null) { if (required) r.err(file, path, '필수 숫자 필드 누락'); return; }
  if (typeof v !== 'number' || !Number.isFinite(v)) return r.err(file, path, `숫자가 아님: ${JSON.stringify(v)}`);
  if (integer && !Number.isInteger(v)) return r.err(file, path, `정수여야 함: ${v}`);
  if (v < min || v > max) r.err(file, path, `범위 밖 ${v} (허용 ${min}~${max})`);
}
function checkIds(r, file, list) {
  const seen = new Set();
  list.forEach((x, i) => {
    if (!isStr(x?.id)) r.err(file, `[${i}].id`, 'id(string) 필수');
    else if (seen.has(x.id)) r.err(file, `[${i}].id`, `중복 id "${x.id}"`);
    else seen.add(x.id);
    if (!isStr(x?.name)) r.err(file, `[${i}].name`, 'name(string) 필수');
  });
  return seen;
}

/** effects[] 공통 검증 ({op, params}) */
function checkEffects(r, file, path, effects, ctx) {
  if (!Array.isArray(effects) || !effects.length) return r.err(file, path, 'effects[] 는 비어있지 않은 배열');
  const ops = new Set(SUPPORTED_OPS());
  effects.forEach((e, i) => {
    const p = `${path}[${i}]`;
    if (!e || !isStr(e.op)) return r.err(file, `${p}.op`, 'op(string) 필수');
    if (e.params != null && (typeof e.params !== 'object' || Array.isArray(e.params))) r.err(file, `${p}.params`, 'params 는 객체');
    if (!ops.has(e.op)) r.warn(file, `${p}.op`, `미지원 op "${e.op}" (런타임에 EFFECT_WARNING 후 스킵)`);
    const prm = e.params ?? {};
    if (['APPLY_BUFF', 'APPLY_DEBUFF'].includes(e.op)) {
      if (!isStr(prm.id)) r.err(file, `${p}.params.id`, '상태 id 필수');
      else if (!ctx.statusIds.has(prm.id) && !prm.stats && !prm.flags) r.err(file, `${p}.params.id`, `rules.statusEffects 에 없는 상태 "${prm.id}" (stats/flags 로 정의 필요)`);
    }
    if (e.op === 'MODIFY_HP' && typeof prm.delta !== 'number') r.err(file, `${p}.params.delta`, 'delta(number) 필수');
    if (e.op === 'PUSH_STEPS' && !Number.isInteger(prm.steps)) r.err(file, `${p}.params.steps`, 'steps(int) 필수');
    if (e.op === 'DRAW_CARDS' && !Number.isInteger(prm.count)) r.err(file, `${p}.params.count`, 'count(int) 필수');
    if (e.op === 'ADD_COMBAT_TRIGGER') checkEffects(r, file, `${p}.params.effects`, prm.effects, ctx);
    // 대상 유효성
    const tt = ctx.targetType;
    if (tt) {
      if (e.op === 'TELEPORT_TO_TILE' && tt !== 'TILE' && prm.tileId == null) r.err(file, `${p}`, 'TELEPORT_TO_TILE 은 targetType TILE 이거나 params.tileId 필요');
      if (e.op === 'DISCARD_RANDOM_ENEMY_CARD' && !['ENEMY_ONE', 'ENEMY_ALL'].includes(tt)) r.err(file, p, 'DISCARD_RANDOM_ENEMY_CARD 는 ENEMY 대상 필요');
      if (tt === 'TILE' && e.op !== 'TELEPORT_TO_TILE') r.warn(file, p, 'TILE 대상 카드의 비-타일 효과는 사용자 자신에게 적용됨');
      if (['MODIFY_DICE_VALUE', 'SET_DICE_WEIGHTS'].includes(e.op) && ['ATTACK', 'DEFENSE'].includes(prm.dice) && ctx.timing && !['PRE_COMBAT', 'ON_ATTACK', 'ON_DEFEND'].includes(ctx.timing)) {
        r.warn(file, p, `${prm.dice} 주사위 보정을 전투 밖 타이밍(${ctx.timing})에 사용 → 다음 전투까지 보관됨`);
      }
    }
  });
}

export function validateRules(rules, r = new Report()) {
  const F = 'rules.json';
  if (!rules || typeof rules !== 'object') { r.err(F, '', 'rules 객체 필수'); return r; }
  checkNum(r, F, 'maxTurns', rules.maxTurns, { integer: true, min: 1, max: 999 });
  checkNum(r, F, 'handLimit', rules.handLimit, { integer: true, min: 1, max: 20 });
  checkNum(r, F, 'startingHand', rules.startingHand, { integer: true, min: 0, max: 20 });
  checkNum(r, F, 'minPlayers', rules.minPlayers, { integer: true, min: 1, max: 8 });
  checkNum(r, F, 'maxPlayers', rules.maxPlayers, { integer: true, min: rules.minPlayers ?? 1, max: 8 });
  if (!Array.isArray(rules.dice?.faces) || !rules.dice.faces.every(Number.isInteger)) r.err(F, 'dice.faces', '정수 배열 필수');
  if (!Array.isArray(rules.dice?.defaultWeights) || rules.dice.defaultWeights.length !== rules.dice?.faces?.length) r.err(F, 'dice.defaultWeights', 'faces 와 같은 길이의 배열');
  checkNum(r, F, 'party.maxPartyCost', rules.party?.maxPartyCost, { integer: true, min: 0, max: 999, required: false });
  for (const [id, st] of Object.entries(rules.statusEffects ?? {})) {
    if (!['BUFF', 'DEBUFF'].includes(st.kind)) r.err(F, `statusEffects.${id}.kind`, 'BUFF|DEBUFF');
  }
  return r;
}

export function validateCharacters(data, ctx, r = new Report()) {
  const F = 'characters.json';
  const chars = data?.characters;
  const passives = data?.passives ?? [];
  if (!Array.isArray(chars) || !chars.length) { r.err(F, 'characters', '비어있지 않은 배열 필수'); return r; }
  const passiveIds = checkIds(r, F, passives);
  passives.forEach((p, i) => {
    if (!HOOKS.includes(p.hook)) r.err(F, `passives[${i}].hook`, `알 수 없는 훅 "${p.hook}"`);
    if (p.targetType && ![...TARGET_TYPES, 'COMBAT_TARGET'].includes(p.targetType)) r.err(F, `passives[${i}].targetType`, `알 수 없는 targetType "${p.targetType}"`);
    checkEffects(r, F, `passives[${i}].effects`, p.effects, { ...ctx, targetType: p.targetType ?? 'SELF' });
  });
  checkIds(r, F, chars);
  chars.forEach((c, i) => {
    const P = `characters[${i}]`;
    if (!ctx.elements.includes(c.element)) r.err(F, `${P}.element`, `알 수 없는 속성 "${c.element}"`);
    checkNum(r, F, `${P}.cost`, c.cost, { integer: true, min: 0, max: 10 });
    if (c.passiveId != null && !passiveIds.has(c.passiveId)) r.err(F, `${P}.passiveId`, `존재하지 않는 패시브 "${c.passiveId}"`);
    if (c.passiveId === undefined) r.err(F, `${P}.passiveId`, 'passiveId 필수 (없으면 null)');
    const st = c.stats ?? {};
    if (!c.stats) r.err(F, `${P}.stats`, 'stats 필수');
    checkNum(r, F, `${P}.stats.maxHp`, st.maxHp, { integer: true, min: 1, max: 99 });
    checkNum(r, F, `${P}.stats.atk`, st.atk, { integer: true, min: 0, max: 30 });
    checkNum(r, F, `${P}.stats.def`, st.def, { integer: true, min: 0, max: 30 });
    checkNum(r, F, `${P}.stats.spd`, st.spd, { integer: true, min: 0, max: 20 });
    checkNum(r, F, `${P}.stats.critRate`, st.critRate, { min: 0, max: 1 });
    checkNum(r, F, `${P}.stats.critDmg`, st.critDmg, { min: 1, max: 5 });
  });
  return r;
}

export function validateAbilities(data, ctx, r = new Report()) {
  const F = 'abilities.json';
  const list = data?.abilities;
  if (!Array.isArray(list) || !list.length) { r.err(F, 'abilities', '비어있지 않은 배열 필수'); return r; }
  checkIds(r, F, list);
  list.forEach((a, i) => {
    const P = `abilities[${i}]`;
    if (!CATEGORIES.includes(a.category)) r.err(F, `${P}.category`, `허용: ${CATEGORIES.join('|')}`);
    if (!TIMINGS.includes(a.timing)) r.err(F, `${P}.timing`, `허용: ${TIMINGS.join('|')}`);
    if (!TARGET_TYPES.includes(a.targetType)) r.err(F, `${P}.targetType`, `허용: ${TARGET_TYPES.join('|')}`);
    checkNum(r, F, `${P}.cost`, a.cost, { integer: true, min: 0, max: 10 });
    if (!isStr(a.description)) r.err(F, `${P}.description`, 'description(string) 필수');
    if (['ON_ATTACK', 'ON_DEFEND'].includes(a.timing) && a.targetType.startsWith('ENEMY')) r.warn(F, `${P}.targetType`, `${a.timing} 카드가 적 대상: 전투 상대에게 적용됨`);
    checkEffects(r, F, `${P}.effects`, a.effects, { ...ctx, targetType: a.targetType, timing: a.timing });
  });
  return r;
}

export function validateMonsters(data, ctx, r = new Report()) {
  const F = 'monsters.json';
  const list = data?.monsters;
  if (!Array.isArray(list) || !list.length) { r.err(F, 'monsters', '비어있지 않은 배열 필수'); return r; }
  checkIds(r, F, list);
  list.forEach((m, i) => {
    const P = `monsters[${i}]`;
    if (!ctx.elements.includes(m.element)) r.err(F, `${P}.element`, `알 수 없는 속성 "${m.element}"`);
    checkNum(r, F, `${P}.hp`, m.hp, { integer: true, min: 1, max: 999 });
    checkNum(r, F, `${P}.atk`, m.atk, { integer: true, min: 0, max: 99 });
    checkNum(r, F, `${P}.def`, m.def, { integer: true, min: 0, max: 99 });
    if (m.rewardCardCount == null && m.rewardHeal == null) r.err(F, P, 'rewardCardCount 또는 rewardHeal 중 하나 필수');
    checkNum(r, F, `${P}.rewardCardCount`, m.rewardCardCount, { integer: true, min: 0, max: 10, required: false });
    checkNum(r, F, `${P}.rewardHeal`, m.rewardHeal, { integer: true, min: 0, max: 99, required: false });
  });
  return r;
}

export function validateMapData(map, ctx, r = new Report(), file = `maps/${map?.mapId ?? '?'}.json`) {
  const { errors, warnings } = analyzeMap(map, { monsterIds: ctx.monsterIds });
  for (const e of errors) r.err(file, 'tiles', e);
  for (const w of warnings) r.warn(file, 'tiles', w);
  for (const [id, t] of Object.entries(map?.traps ?? {})) {
    if (t.status && !ctx.statusIds.has(t.status)) r.err(file, `traps.${id}.status`, `알 수 없는 상태 "${t.status}"`);
  }
  return r;
}

/** @param bundle { rules, characters, abilities, monsters, map | maps[] } */
export function validateGameData(bundle) {
  const r = new Report();
  validateRules(bundle.rules, r);
  const ctx = {
    elements: bundle.rules?.elements?.list ?? DEFAULT_ELEMENTS,
    statusIds: new Set(Object.keys(bundle.rules?.statusEffects ?? {})),
    monsterIds: new Set((bundle.monsters?.monsters ?? []).map((m) => m.id)),
  };
  validateCharacters(bundle.characters, ctx, r);
  validateAbilities(bundle.abilities, ctx, r);
  validateMonsters(bundle.monsters, ctx, r);
  for (const m of bundle.maps ?? (bundle.map ? [bundle.map] : [])) validateMapData(m, ctx, r);
  if (!bundle.maps && !bundle.map) r.err('maps', '', '맵 데이터 필수');
  return { ok: r.errors.length === 0, errors: r.errors, warnings: r.warnings };
}

export function assertValidGameData(bundle) {
  const res = validateGameData(bundle);
  if (!res.ok) {
    throw new Error(`데이터 검증 실패 (${res.errors.length}건):\n${res.errors.map((e) => `- [${e.file}] ${e.path}: ${e.message}`).join('\n')}`);
  }
  return res;
}

export function formatReport(res) {
  const lines = [`검증 ${res.ok ? '통과' : '실패'}: 오류 ${res.errors.length}, 경고 ${res.warnings.length}`];
  for (const e of res.errors) lines.push(`  ✗ [${e.file}] ${e.path}: ${e.message}`);
  for (const w of res.warnings) lines.push(`  ! [${w.file}] ${w.path}: ${w.message}`);
  return lines.join('\n');
}
