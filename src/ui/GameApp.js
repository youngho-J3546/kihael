// 화면 컨트롤러: 설정 화면 → 경기. 코어 dispatch 결과 이벤트를 AnimationQueue 로 재생하고,
// 재생 중에는 입력을 잠근 뒤 끝나면 다음 입력(사람) 또는 봇 결정을 진행한다.
import { createGameState, PHASE, getActivePlayerId } from '../core/GameState.js';
import { dispatch, getAllowedActions, getExpectedActor } from '../core/TurnManager.js';
import { validateParty, getEffectiveStats } from '../core/CharacterSystem.js';
import { getPlayableCards, canUseCard } from '../core/EffectResolver.js';
import { reachableWithin } from '../core/MapGraph.js';
import { BotController, BOT_MODES } from '../ai/BotController.js';
import { AnimationQueue } from './AnimationQueue.js';
import { SoundBus, attachWebAudioSynth } from './SoundBus.js';
import { BoardRenderer, PLAYER_COLORS, ELEMENT_COLORS } from './BoardRenderer.js';
import { DiceAnimator } from './DiceAnimator.js';
import { portraitURL } from './PixelArt.js';
import { CombatModal } from './CombatModal.js';
import { ViewModel } from './ViewModel.js';
import { formatEvent, phaseKo, statusKo } from './EventFormatter.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const TIMING_KO = { BEFORE_ROLL: '굴림 전', ON_ROLL: '굴림 직후', BEFORE_STEP: '이동 중', ON_ARRIVE: '도착 시', PRE_COMBAT: '전투 전', ON_ATTACK: '공격 시', ON_DEFEND: '방어 시', MAIN_PHASE: '메인' };
const TARGET_KO = { SELF: '자신', ALLY_ONE: '아군 1', ALLY_ALL: '아군 전체', ENEMY_ONE: '적 1', ENEMY_ALL: '적 전체', TILE: '타일' };
const DEFAULT_PARTIES = [
  ['wind_scout', 'iron_warden', 'drum_captain'],
  ['ember_sage', 'dawn_cleric', 'mist_runner'],
  ['tide_lancer', 'dune_hunter', 'grave_monk'],
  ['spark_gunner', 'mist_runner', 'dawn_cleric'],
];

export class GameApp {
  constructor(root, bundle, { assets = null } = {}) {
    this.root = root;
    this.bundle = bundle;
    this.assets = assets;
    this.state = null;
    this.view = null;
    this.bots = {};
    this.targeting = null; // { cardId, targetType, window }
    this.sound = new SoundBus({ enabled: true });
    attachWebAudioSynth(this.sound);
    this.renderer = new BoardRenderer($('#board'), { assets });
    this.diceAnim = new DiceAnimator($('#dice-overlay'));
    this.combatModal = new CombatModal($('#combat-modal'), { portraitOf: (v) => this.portraitOf(v) });
    this.queue = new AnimationQueue({
      soundBus: this.sound,
      onEvent: (e, info) => this.presentEvent(e, info),
      onLockChange: (locked) => this.root.classList.toggle('locked', locked),
      onIdle: () => this.afterIdle(),
    });
    this.bindGlobal();
    this.showSetup();
  }

  /** 초상 이미지 URL: 등록된 이미지 에셋 → 없으면 픽셀아트. v = {charId|monsterId|unitId, element} */
  portraitOf(v) {
    const chars = this.bundle.characters.characters;
    const mons = this.bundle.monsters.monsters;
    const charId = v.charId ?? (v.unitId && this.state?.units[v.unitId]?.charId);
    const def = charId ? chars.find((c) => c.id === charId) : mons.find((m) => m.id === v.monsterId);
    if (!def) return '';
    return this.assets?.portrait?.(def.id) ?? portraitURL(def.look ?? {}, def.element, 4);
  }

  // ───────────── 설정 화면 ─────────────
  showSetup() {
    const chars = this.bundle.characters.characters;
    const rules = this.bundle.rules;
    const charOpts = (sel) => chars.map((c) => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)} · ${c.element} · 코스트 ${c.cost}</option>`).join('');
    const row = (i) => `
      <fieldset class="seat" data-seat="${i}">
        <legend style="color:${PLAYER_COLORS[i]}">플레이어 ${i + 1}</legend>
        <label>이름 <input name="name" value="${i === 0 ? '나' : `CPU ${i}`}" maxlength="10"></label>
        <label>조작 <select name="ctrl"><option value="HUMAN" ${i === 0 ? 'selected' : ''}>사람</option>
          ${BOT_MODES.map((m) => `<option value="${m}" ${i !== 0 && m === BOT_MODES[i % 4] ? 'selected' : ''}>봇 · ${m}</option>`).join('')}</select></label>
        <div class="party">${[0, 1, 2].map((k) => `<select name="m${k}"><option value="">(비움)</option>${charOpts(DEFAULT_PARTIES[i][k])}</select>`).join('')}</div>
        <div class="party-info"></div>
      </fieldset>`;
    $('#setup').innerHTML = `
      <div class="setup-card">
        <h1>주사위 행로 <small>Dice Road</small></h1>
        <p class="sub">2~4인 턴제 보드 RPG · 결승점 도달 / 상대 섬멸 / ${rules.maxTurns}턴 판정</p>
        <div class="setup-top">
          <label>인원 <select id="player-count">${[2, 3, 4].map((n) => `<option ${n === 2 ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
          <label>시드 <input id="seed" value="${Math.random().toString(36).slice(2, 8)}" size="10"></label>
          <span class="hint">파티 1~${rules.party.maxSize}명 · 코스트 상한 ${rules.party.maxPartyCost} · 첫 칸이 리더</span>
        </div>
        <div id="seats">${[0, 1, 2, 3].map(row).join('')}</div>
        <div class="setup-actions"><button id="start-btn" class="primary">경기 시작</button></div>
      </div>`;
    $('#setup').classList.add('show');
    const refresh = () => {
      const n = Number($('#player-count').value);
      let ok = true;
      document.querySelectorAll('.seat').forEach((el, i) => {
        el.style.display = i < n ? '' : 'none';
        const members = [0, 1, 2].map((k) => $(`[name=m${k}]`, el).value).filter(Boolean);
        const r = validateParty(rules, Object.fromEntries(chars.map((c) => [c.id, c])), { members });
        const faces = members.map((id) => `<img class="mini" src="${this.portraitOf({ charId: id })}" alt="">`).join('');
        $('.party-info', el).innerHTML = faces + (r.ok ? `<span class="ok">코스트 ${r.cost}/${rules.party.maxPartyCost} ✓</span>` : `<span class="err">${r.errors.map((e) => esc(e.message)).join(' · ')}</span>`);
        if (i < n && !r.ok) ok = false;
      });
      $('#start-btn').disabled = !ok;
    };
    $('#setup').oninput = refresh;
    refresh();
    $('#start-btn').onclick = () => this.startMatch();
  }

  startMatch() {
    const n = Number($('#player-count').value);
    const deck = this.bundle.abilities.abilities.map((a) => a.id);
    const players = [...document.querySelectorAll('.seat')].slice(0, n).map((el, i) => {
      const ctrl = $('[name=ctrl]', el).value;
      return {
        id: `P${i + 1}`,
        name: $('[name=name]', el).value || `P${i + 1}`,
        isBot: ctrl !== 'HUMAN',
        botMode: ctrl === 'HUMAN' ? 'BALANCED' : ctrl,
        party: { members: [0, 1, 2].map((k) => $(`[name=m${k}]`, el).value).filter(Boolean), leaderIndex: 0 },
        deck,
      };
    });
    const seed = $('#seed').value || 'dice';
    this.state = createGameState({ seed, data: this.bundle, players });
    this.bots = Object.fromEntries(players.filter((p) => p.isBot).map((p) => [p.id, new BotController({ mode: p.botMode, seed: `${seed}:${p.id}` })]));
    this.view = new ViewModel(this.state);
    $('#setup').classList.remove('show');
    $('#result').classList.remove('show');
    $('#log').innerHTML = '';
    this.renderer.setState(this.state, this.view);
    this.renderAll();
    this.act({ type: 'START_MATCH' });
  }

  // ───────────── 액션 처리 ─────────────
  act(action) {
    if (this.queue.locked || !this.state) return false;
    const r = dispatch(this.state, action);
    if (!r.ok) {
      this.toast(r.events[0].reason);
      this.log(formatEvent(r.events[0], this.state), 'warn');
      return false;
    }
    this.state = r.state;
    this.targeting = null;
    this.renderer.setState(this.state, this.view);
    this.renderControls(true);
    this.queue.enqueue(r.events);
    return true;
  }

  afterIdle() {
    if (!this.state) return;
    this.view.syncFrom(this.state);
    this.combatModal.close();
    this.renderAll();
    if (this.state.phase === PHASE.MATCH_END) { this.showResult(); return; }
    const actor = getExpectedActor(this.state);
    if (actor && this.bots[actor]) {
      clearTimeout(this.botTimer);
      this.botTimer = setTimeout(() => {
        const a = this.bots[actor].decide(this.state);
        if (a) this.act(a);
      }, 420 / this.queue.speed);
    }
  }

  // ───────────── 이벤트 연출 ─────────────
  presentEvent(e, { durationMs }) {
    const s = this.state;
    const text = formatEvent(e, s);
    if (text) this.log(text, e.type);
    const prevTile = this.view.units[e.unitId]?.tileId;
    this.view.apply(e);
    switch (e.type) {
      case 'UNIT_STEP': this.renderer.tweenUnit(e.unitId, e.from, e.to, durationMs * 0.9); break;
      case 'UNIT_WARPED': case 'UNIT_PUSHED': case 'UNIT_ADVANCED': this.renderer.tweenUnit(e.unitId, prevTile, e.to, durationMs * 0.9); break;
      case 'DICE_ROLLED':
        this.diceAnim.roll({ dice: e.dice, value: e.value, trace: e.trace, durationMs, label: `${s.units[e.unitId].name} 이동` });
        break;
      case 'UNIT_DAMAGED': this.renderer.flashUnit(e.unitId); this.renderer.popText(this.view.units[e.unitId]?.tileId, `-${e.amount}`, '#f87171'); this.combatModal.setHp(e.unitId, e.hp); break;
      case 'UNIT_HEALED': this.renderer.popText(this.view.units[e.unitId]?.tileId, `+${e.amount}`, '#4ade80'); break;
      case 'STATUS_APPLIED': this.renderer.popText(this.view.units[e.unitId]?.tileId, statusKo(e.statusId), '#c4b5fd'); break;
      case 'CARD_USED': this.toast(`🃏 ${s.players[e.playerId].name}: ${s.defs.abilities[e.cardId].name}`); break;
      case 'COMBAT_START': this.combatModal.open(e); break;
      case 'COMBAT_PHASE': this.combatModal.phase({ PRE_COMBAT_CARD: '전투 전 카드', DICE_ROLL_PHASE: '주사위 대결', DAMAGE_CALC: '피해 계산', POST_COMBAT: '전투 후', COUNTER_ATTACK: '반격!' }[e.combatPhase] ?? ''); break;
      case 'COMBAT_DICE_ROLLED': this.combatModal.dice(e); break;
      case 'COMBAT_DAMAGE_CALC': this.combatModal.damage(e); break;
      case 'COMBAT_DEFEATED': this.combatModal.defeated(e.defenderKey); break;
      case 'TURN_STARTED': this.banner(`${s.players[e.playerId].name} 차례 · ${e.turn}턴`, PLAYER_COLORS[s.playerOrder.indexOf(e.playerId)]); break;
      case 'GOAL_REACHED': this.banner('🏁 결승점 도달!', '#facc15'); break;
      default: break;
    }
    this.renderer.kick();
    this.renderHud();
  }

  // ───────────── 렌더링 ─────────────
  renderAll() {
    this.renderer.setState(this.state, this.view);
    this.renderHud();
    this.renderControls();
    this.renderBoardHints();
  }

  renderHud() {
    const s = this.state;
    if (!s) return;
    const active = getActivePlayerId(s);
    $('#hud-turn').innerHTML = `<b>${s.turn}</b>/${s.rules.maxTurns}턴`;
    $('#hud-phase').innerHTML = `<span class="dot" style="background:${PLAYER_COLORS[s.playerOrder.indexOf(active)]}"></span>${esc(s.players[active].name)} · ${phaseKo(s.phase)}`;
    $('#hud-players').innerHTML = s.playerOrder.map((pid, i) => {
      const p = s.players[pid];
      const units = p.unitIds.map((id) => this.view.units[id]);
      const dist = Math.min(...units.filter((u) => u.alive).map((u) => s.map.distanceToGoal[u.tileId] ?? 99));
      return `<div class="pcard ${pid === active ? 'active' : ''}" style="--pc:${PLAYER_COLORS[i]}">
        <div class="pname">${esc(p.name)}${p.isBot ? ' <small>BOT</small>' : ''} <span class="dist" title="결승점 잔여 거리">🏁${Number.isFinite(dist) ? dist : '-'}</span> <span title="에너지">⚡${p.energy}</span> <span title="핸드">🂠${p.hand.length}</span></div>
        <div class="portraits">${units.map((u) => `<div class="por ${u.alive ? '' : 'dead'} ${p.leaderId === u.id ? 'leader' : ''}" title="${esc(u.name)} ${u.hp}/${u.maxHp}${u.statuses.length ? ' · ' + u.statuses.map(statusKo).join(',') : ''}" data-unit="${u.id}">
          <img class="face" style="border-color:${ELEMENT_COLORS[u.element]}" src="${this.portraitOf({ unitId: u.id })}" alt="${esc(u.name)}">
          <span class="hp"><i style="width:${Math.round((u.hp / u.maxHp) * 100)}%"></i></span></div>`).join('')}</div></div>`;
    }).join('');
    $('#btn-speed').textContent = `${this.queue.speed}x`;
    $('#btn-sound').textContent = this.sound.enabled ? '🔊' : '🔇';
  }

  /** 하단 도크: 핸드 + 상황별 액션 버튼 */
  renderControls(forceLocked = false) {
    const s = this.state;
    const dock = $('#dock-actions');
    const hand = $('#hand');
    if (!s) return;
    const actor = getExpectedActor(s);
    const human = actor && !this.bots[actor] && !forceLocked && !this.queue.locked;
    const viewer = human ? actor : Object.keys(s.players).find((pid) => !this.bots[pid]) ?? s.playerOrder[0];
    const allowed = getAllowedActions(s);
    let window = null;
    let userUnitId = s.turnCtx.activeUnitId;
    if (s.phase === PHASE.PRE_MOVE_ACTION) window = 'PRE_MOVE';
    if (s.phase === PHASE.COMBAT && s.turnCtx.combat?.pending) { window = s.turnCtx.combat.pending.window; userUnitId = s.turnCtx.combat.pending.unitId; }
    const playable = human && window ? new Set(getPlayableCards(s, actor, window, { userUnitId, combat: s.turnCtx.combat })) : new Set();

    const p = s.players[viewer];
    $('#hand-owner').innerHTML = `${esc(p.name)}의 핸드 <small>(${p.hand.length}/${s.rules.handLimit}) ⚡${p.energy}</small>`;
    hand.innerHTML = p.hand.map((cid, i) => {
      const d = s.defs.abilities[cid];
      const can = playable.has(cid);
      const why = !can && human && window ? canUseCard(s, actor, cid, window, { userUnitId, combat: s.turnCtx.combat }).reason : '';
      return `<button class="card cat-${d.category} ${can ? 'can' : ''} ${this.targeting?.cardId === cid ? 'sel' : ''}" data-card="${cid}" data-idx="${i}" ${can ? '' : 'disabled'}>
        <span class="cost">${d.cost}</span><b>${esc(d.name)}</b>
        <span class="meta">${TIMING_KO[d.timing]} · ${TARGET_KO[d.targetType]}</span>
        <span class="desc">${esc(d.description)}</span>${why ? `<span class="why">${why}</span>` : ''}</button>`;
    }).join('') || '<div class="empty">핸드 없음</div>';

    const buttons = [];
    if (human) {
      if (s.phase === PHASE.PRE_MOVE_ACTION) {
        buttons.push(`<button class="primary" data-act="ROLL_DICE">🎲 주사위 굴리기 <kbd>Space</kbd></button>`);
        const own = s.players[actor].unitIds.map((id) => s.units[id]).filter((u) => u.alive);
        if (own.length > 1) buttons.push(`<span class="label">이동 캐릭터:</span>${own.map((u) => `<button class="${u.id === s.turnCtx.activeUnitId ? 'on' : ''}" data-select="${u.id}">${esc(u.name.split(' ').pop())}</button>`).join('')}`);
      }
      if (s.phase === PHASE.MOVING && s.turnCtx.move?.pending?.kind === 'BRANCH_CHOICE') {
        const pend = s.turnCtx.move.pending;
        buttons.push(`<span class="label">갈림길 (남은 ${s.turnCtx.move.remaining}칸):</span>` + pend.options.map((o, i) => `<button data-branch="${o.tileId}"><kbd>${i + 1}</kbd> ${esc(o.label ?? `${o.tileId}번`)} · ${o.direction} · 🏁${o.distanceToGoal ?? '?'}</button>`).join(''));
      }
      if (s.phase === PHASE.MOVING && s.turnCtx.move?.pending?.kind === 'PASS_ENCOUNTER') {
        const pend = s.turnCtx.move.pending;
        buttons.push(`<span class="label">적을 지나치는 중:</span>` + pend.targets.map((t) => `<button class="danger" data-engage="${t}">⚔ ${esc(s.units[t].name)} 습격</button>`).join('') + `<button data-engage="">지나친다</button>`);
      }
      if (s.phase === PHASE.COMBAT && allowed.includes('PASS')) {
        buttons.push(`<span class="label">전투 카드 (${s.turnCtx.combat.pending.side === 'ATTACKER' ? '공격측' : '방어측'}):</span><button data-act="PASS">패스</button>`);
      }
      if (this.targeting) {
        buttons.push(`<span class="label tgt">🎯 대상 선택: ${TARGET_KO[this.targeting.targetType]} — 보드에서 클릭 <kbd>Esc</kbd> 취소</span>`);
      }
    } else if (s.phase !== PHASE.MATCH_END) {
      const playing = forceLocked || this.queue.locked;
      buttons.push(`<span class="label waiting">${playing ? '연출 재생 중…' : actor ? `${esc(s.players[actor].name)} 생각 중…` : ''}</span>`);
      if (playing) buttons.push(`<button data-skip="1">연출 스킵 ⏩ <kbd>Enter</kbd></button>`);
    }
    dock.innerHTML = buttons.join('');
  }

  renderBoardHints() {
    const s = this.state;
    const hl = new Map();
    let focus = [];
    const actor = getExpectedActor(s);
    const human = actor && !this.bots[actor];
    const pend = s.turnCtx.move?.pending;
    if (pend?.kind === 'BRANCH_CHOICE') pend.options.forEach((o) => hl.set(o.tileId, '#facc15'));
    if (pend?.kind === 'PASS_ENCOUNTER') focus = pend.targets;
    if (this.targeting && human) {
      const t = this.targeting;
      const me = s.units[s.turnCtx.activeUnitId];
      if (t.targetType === 'TILE') {
        const range = s.defs.abilities[t.cardId].effects.find((e) => e.op === 'TELEPORT_TO_TILE')?.params?.range ?? 4;
        reachableWithin(s.map, me.currentTileId, range).filter((id) => s.map.tiles[id].type !== 'GOAL').forEach((id) => hl.set(id, '#22d3ee'));
      } else {
        focus = Object.values(s.units).filter((u) => u.alive && (t.targetType.startsWith('ENEMY') ? u.ownerId !== me.ownerId : u.ownerId === me.ownerId)).map((u) => u.id);
      }
    }
    if (s.phase === PHASE.PRE_MOVE_ACTION && !this.targeting && s.turnCtx.activeUnitId) focus = [s.turnCtx.activeUnitId];
    this.renderer.setHighlights(hl);
    this.renderer.setFocusUnits(focus);
  }

  // ───────────── 입력 ─────────────
  bindGlobal() {
    $('#dock-actions').addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      if (b.dataset.skip) { this.queue.skipAll(); this.diceAnim.hide(); return; }
      const actor = getExpectedActor(this.state);
      if (b.dataset.act) this.act({ type: b.dataset.act, playerId: actor });
      else if (b.dataset.select) { this.act({ type: 'SELECT_UNIT', playerId: actor, payload: { unitId: b.dataset.select } }); }
      else if (b.dataset.branch) this.act({ type: 'CHOOSE_BRANCH', playerId: actor, payload: { tileId: Number(b.dataset.branch) } });
      else if (b.dataset.engage !== undefined) this.act({ type: 'RESOLVE_ENCOUNTER', playerId: actor, payload: { engage: !!b.dataset.engage, targetId: b.dataset.engage || null } });
    });
    $('#hand').addEventListener('click', (ev) => {
      const b = ev.target.closest('button.card');
      if (!b || b.disabled) return;
      this.selectCard(b.dataset.card);
    });
    const canvas = $('#board');
    const pos = (ev) => { const r = canvas.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
    canvas.addEventListener('mousemove', (ev) => {
      const t = this.renderer.tileAt(...pos(ev));
      if (t !== this.renderer.hoverTileId) {
        this.renderer.hoverTileId = t;
        this.renderer.draw();
        this.showTileTip(t, ev);
      }
    });
    canvas.addEventListener('mouseleave', () => { this.renderer.hoverTileId = null; $('#tip').classList.remove('show'); this.renderer.draw(); });
    canvas.addEventListener('click', (ev) => this.onBoardClick(...pos(ev)));
    window.addEventListener('resize', () => this.renderer.resize());
    window.addEventListener('keydown', (ev) => this.onKey(ev));
    $('#btn-speed').onclick = () => { this.queue.setSpeed(this.queue.speed === 1 ? 2 : 1); this.renderHud(); };
    $('#btn-sound').onclick = () => { this.sound.enabled = !this.sound.enabled; this.renderHud(); };
    // 설정 화면이 곧 확인 단계 (confirm() 은 샌드박스 프레임에서 차단될 수 있음)
    $('#btn-new').onclick = () => { this.queue.skipAll(); clearTimeout(this.botTimer); this.showSetup(); };
  }

  selectCard(cardId) {
    const s = this.state;
    const def = s.defs.abilities[cardId];
    const actor = getExpectedActor(s);
    if (['ALLY_ONE', 'ENEMY_ONE', 'TILE'].includes(def.targetType) && !(s.phase === PHASE.COMBAT && def.targetType === 'ENEMY_ONE')) {
      this.targeting = this.targeting?.cardId === cardId ? null : { cardId, targetType: def.targetType };
      this.renderControls();
      this.renderBoardHints();
      return;
    }
    this.act({ type: 'USE_CARD', playerId: actor, payload: { cardId } });
  }

  onBoardClick(x, y) {
    const s = this.state;
    if (!s || this.queue.locked) return;
    const actor = getExpectedActor(s);
    if (!actor || this.bots[actor]) return;
    const tileId = this.renderer.tileAt(x, y);
    const unitId = this.renderer.unitAt(x, y);
    if (this.targeting) {
      const t = this.targeting;
      if (t.targetType === 'TILE' && tileId != null) this.act({ type: 'USE_CARD', playerId: actor, payload: { cardId: t.cardId, tileId } });
      else if (t.targetType !== 'TILE' && unitId) this.act({ type: 'USE_CARD', playerId: actor, payload: { cardId: t.cardId, targetId: unitId } });
      return;
    }
    const pend = s.turnCtx.move?.pending;
    if (pend?.kind === 'BRANCH_CHOICE' && pend.options.some((o) => o.tileId === tileId)) {
      this.act({ type: 'CHOOSE_BRANCH', playerId: actor, payload: { tileId } });
    } else if (pend?.kind === 'PASS_ENCOUNTER' && unitId && pend.targets.includes(unitId)) {
      this.act({ type: 'RESOLVE_ENCOUNTER', playerId: actor, payload: { engage: true, targetId: unitId } });
    } else if (s.phase === PHASE.PRE_MOVE_ACTION && unitId && s.units[unitId].ownerId === actor) {
      this.act({ type: 'SELECT_UNIT', playerId: actor, payload: { unitId } });
    }
  }

  onKey(ev) {
    const s = this.state;
    if (!s || ev.target.tagName === 'INPUT' || ev.target.tagName === 'SELECT') return;
    if (ev.key === 'Escape' && this.targeting) { this.targeting = null; this.renderControls(); this.renderBoardHints(); return; }
    if (this.queue.locked) { if (ev.key === 'Enter') this.queue.skipAll(); return; }
    const actor = getExpectedActor(s);
    if (!actor || this.bots[actor]) return;
    const pend = s.turnCtx.move?.pending;
    if (ev.key === ' ' && s.phase === PHASE.PRE_MOVE_ACTION) { ev.preventDefault(); this.act({ type: 'ROLL_DICE', playerId: actor }); }
    if (pend?.kind === 'BRANCH_CHOICE') {
      const i = Number(ev.key) - 1;
      if (pend.options[i]) this.act({ type: 'CHOOSE_BRANCH', playerId: actor, payload: { tileId: pend.options[i].tileId } });
      if (ev.key === 'Enter') this.act({ type: 'CHOOSE_BRANCH', playerId: actor, payload: {} });
    }
    if (pend?.kind === 'PASS_ENCOUNTER' && (ev.key === 'n' || ev.key === 'Escape')) this.act({ type: 'RESOLVE_ENCOUNTER', playerId: actor, payload: { engage: false } });
  }

  showTileTip(tileId, ev) {
    const tip = $('#tip');
    if (tileId == null) { tip.classList.remove('show'); return; }
    const s = this.state;
    const t = s.map.tiles[tileId];
    const lines = [`<b>${tileId}번 · ${t.type}</b>${t.label ? ` ${esc(t.label)}` : ''}`, `결승점까지 ${s.map.distanceToGoal[tileId] ?? '도달 불가'}칸`];
    if (t.type === 'MONSTER') { const m = s.defs.monsters[t.enemy_id]; lines.push(`${esc(m.name)} (${m.element}) HP${m.hp} ATK${m.atk} DEF${m.def}`); }
    if (t.type === 'TRAP') { const tr = s.map.traps[t.trap_id]; if (tr) lines.push(`${esc(tr.name)}: 피해 ${tr.damage ?? 0}${tr.status ? ` + ${statusKo(tr.status)}` : ''}`); }
    if (t.value != null && t.type !== 'MONSTER') lines.push(`값: ${t.value}`);
    for (const u of Object.values(this.view.units).filter((x) => x.alive && x.tileId === tileId)) {
      const st = getEffectiveStats(s, s.units[u.id]);
      lines.push(`<span style="color:${PLAYER_COLORS[s.playerOrder.indexOf(u.ownerId)]}">● ${esc(u.name)}</span> HP${u.hp}/${u.maxHp} ATK${st.atk} DEF${st.def}`);
    }
    tip.innerHTML = lines.join('<br>');
    tip.style.left = `${ev.clientX + 14}px`;
    tip.style.top = `${ev.clientY + 14}px`;
    tip.classList.add('show');
  }

  // ───────────── 기타 UI ─────────────
  log(text, kind = '') {
    if (!text) return;
    const el = document.createElement('div');
    el.className = `log-line ${kind}`;
    el.textContent = text;
    const box = $('#log');
    box.appendChild(el);
    while (box.children.length > 300) box.firstChild.remove();
    box.scrollTop = box.scrollHeight;
  }

  toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => t.classList.remove('show'), 1600);
  }

  banner(text, color) {
    const b = $('#banner');
    b.textContent = text;
    b.style.setProperty('--bc', color);
    b.classList.remove('show');
    void b.offsetWidth;
    b.classList.add('show');
  }

  showResult() {
    const s = this.state;
    const r = s.result;
    const how = { RACE: '레이스 승리 — 결승점 도달', ANNIHILATION: '섬멸 승리 — 상대 파티 전멸', TURN_LIMIT: '턴 제한 판정승' }[r.type];
    $('#result').innerHTML = `<div class="result-card">
      <h2>${r.draw ? '무승부' : `🏆 ${esc(s.players[r.winnerId].name)} 승리!`}</h2><p>${how} · ${r.turn}턴 · 시드 ${esc(s.seed)}</p>
      <table><tr><th>순위</th><th>플레이어</th><th>잔여 거리</th><th>생존</th><th>HP 비율</th></tr>
      ${r.standings.map((x, i) => `<tr><td>${i + 1}</td><td style="color:${PLAYER_COLORS[s.playerOrder.indexOf(x.playerId)]}">${esc(s.players[x.playerId].name)}</td><td>${x.distance ?? '-'}</td><td>${x.aliveCount}</td><td>${Math.round(x.hpRatio * 100)}%</td></tr>`).join('')}</table>
      <div class="setup-actions"><button class="primary" id="again">새 경기</button></div></div>`;
    $('#result').classList.add('show');
    $('#again').onclick = () => { $('#result').classList.remove('show'); this.showSetup(); };
  }
}
