// 전투 모달: 공격자/방어자 카드, 주사위 대결, 속성 상성/크리티컬/피해량 팝업
import { dieFaceHTML } from './DiceAnimator.js';
import { ELEMENT_COLORS } from './BoardRenderer.js';

const ELEMENT_KO = { FIRE: '화', WATER: '수', WIND: '풍', EARTH: '지', NEUTRAL: '무' };

function fighterHTML(v, side, portrait = '') {
  const pct = Math.max(0, Math.round((v.hp / v.maxHp) * 100));
  return `<div class="fighter ${side}" data-key="${v.key}">
    ${portrait ? `<img class="f-sprite" src="${portrait}" alt="">` : ''}
    <div class="f-head"><span class="elem" style="background:${ELEMENT_COLORS[v.element]}">${ELEMENT_KO[v.element] ?? v.element}</span>
      <b>${v.name}</b>${v.kind === 'MONSTER' ? ' <small>몬스터</small>' : ''}</div>
    <div class="hpbar"><i style="width:${pct}%"></i><span>${v.hp}/${v.maxHp}</span></div>
    <div class="f-stats">ATK ${v.atk} · DEF ${v.def} · 크리 ${Math.round(v.critRate * 100)}%×${v.critDmg}</div>
    <div class="f-die"></div></div>`;
}

export class CombatModal {
  constructor(root, { portraitOf = () => '' } = {}) {
    this.root = root;
    this.portraitOf = portraitOf;
    this.fighters = {};
  }

  open(e) {
    this.fighters = { [e.attacker.key]: e.attacker, [e.defender.key]: e.defender };
    this.root.innerHTML = `<div class="combat-card">
      <div class="combat-title">⚔ 전투</div>
      <div class="fighters">${fighterHTML(e.attacker, 'atk', this.portraitOf(e.attacker))}<div class="vs">VS</div>${fighterHTML(e.defender, 'def', this.portraitOf(e.defender))}</div>
      <div class="combat-phase"></div><div class="combat-calc"></div><div class="combat-pop"></div></div>`;
    this.root.classList.add('show');
  }

  phase(text) {
    const el = this.root.querySelector('.combat-phase');
    if (el) el.textContent = text;
  }

  dice(e) {
    const set = (key, roll, label) => {
      const el = this.root.querySelector(`.fighter[data-key="${CSS.escape(key)}"] .f-die`);
      if (el) el.innerHTML = `<small>${label}</small>${roll.dice.map(dieFaceHTML).join('')}${roll.value !== roll.raw ? `<em>⇒ ${roll.value}</em>` : ''}`;
    };
    set(e.attackerKey, e.attackRoll, e.isCounter ? '반격' : '공격');
    set(e.defenderKey, e.defenseRoll, '방어');
  }

  damage(e) {
    const calc = this.root.querySelector('.combat-calc');
    const pop = this.root.querySelector('.combat-pop');
    if (!calc) return;
    const elem = e.elementMult > 1 ? `<b class="good">유리 ×${e.elementMult}</b>` : e.elementMult < 1 ? `<b class="bad">불리 ×${e.elementMult}</b>` : `×${e.elementMult}`;
    calc.innerHTML = `공격 ${e.atk}+🎲${e.atkDie}${e.atkBonus ? `${e.atkBonus > 0 ? '+' : ''}${e.atkBonus}` : ''} = <b>${e.atkPower}</b>
      vs 방어 ${e.def}+🎲${e.defDie}${e.defBonus ? `${e.defBonus > 0 ? '+' : ''}${e.defBonus}` : ''} = <b>${e.defPower}</b>
      <br>속성 ${elem} · 크리 ${e.crit ? `<b class="crit">×${e.critMult}</b>` : '×1'}${e.penaltyMult !== 1 ? ` · 피격 ×${e.penaltyMult}` : ''}
      <br><code>${e.formula}</code>`;
    pop.className = `combat-pop show ${e.crit ? 'crit' : ''}`;
    pop.textContent = e.damage > 0 ? `${e.crit ? 'CRITICAL! ' : ''}-${e.damage}${e.defenseBroken ? ' 방어 붕괴!' : ''}` : '막아냈다!';
    // 공격 측 돌진 + 방어 측 피격 흔들림 (CSS 애니메이션 재시작)
    const anim = (key, cls) => {
      const el = this.root.querySelector(`.fighter[data-key="${CSS.escape(key)}"] .f-sprite`);
      if (!el) return;
      el.classList.remove('lunge', 'hit'); void el.offsetWidth; el.classList.add(cls);
    };
    anim(e.attackerKey, 'lunge');
    if (e.damage > 0) anim(e.defenderKey, 'hit');
    const target = this.fighters[e.defenderKey];
    if (target) this.setHp(e.defenderKey, Math.max(0, target.hp - e.damage));
  }

  setHp(key, hp) {
    const v = this.fighters[key];
    if (!v) return;
    v.hp = hp;
    const el = this.root.querySelector(`.fighter[data-key="${CSS.escape(key)}"] .hpbar`);
    if (el) el.innerHTML = `<i style="width:${Math.max(0, Math.round((hp / v.maxHp) * 100))}%"></i><span>${hp}/${v.maxHp}</span>`;
  }

  defeated(key) {
    this.root.querySelector(`.fighter[data-key="${CSS.escape(key)}"]`)?.classList.add('down');
  }

  close() {
    this.root.classList.remove('show');
  }
}
