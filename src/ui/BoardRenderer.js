// 쿼터뷰(아이소메트릭) 픽셀아트 보드 렌더러.
// 월드 좌표 = 도트 단위 (타일 32×16). 화면 = 월드 × scale. 정적 레이어(지면·다리·타일)는 리사이즈 때만 다시 그리고,
// 매 프레임 소품·몬스터·유닛을 화면 Y 순으로 그린 뒤 UI 오버레이(라벨·HP·상태·플로팅 텍스트)를 화면 해상도로 그린다.
// 이미지 에셋(AssetStore)이 등록돼 있으면 해당 타일/유닛은 이미지로, 없으면 코드 픽셀아트로 그린다.
import { ISO, blockSprite, unitSprite, propSprite } from './PixelArt.js';

export const PLAYER_COLORS = ['#f43f5e', '#38bdf8', '#a3e635', '#f59e0b'];
export const ELEMENT_COLORS = { FIRE: '#f97316', WATER: '#3b82f6', WIND: '#10b981', EARTH: '#a16207', NEUTRAL: '#94a3b8' };
const STATUS_ICON = { freeze: '❄', stun: '✦', no_move: '⛓', poison: '☠', burn: '♨', slow: '≈', weaken: '↓', vulnerable: '◎', shield: '◈', guard: '▣', rage: '↑', counter: '↺' };
const TILE_PROP = { BRANCH: 'sign', START: 'flagStart', GOAL: 'flagGoal', CARD_DRAW: 'chest', HEAL: 'heart', TRAP: 'spikes' };
const VALUE_TYPES = ['HEAL', 'DAMAGE', 'PUSH', 'CARD_DRAW'];
const VALUE_COLOR = { HEAL: '#4ade80', DAMAGE: '#f87171', PUSH: '#fcd34d', CARD_DRAW: '#93c5fd' };
const LABEL_TYPES = ['START', 'GOAL', 'BRANCH', 'WARP'];
const { TW, TH, BLOCK, GROUND } = ISO;
const HEADROOM = 34; // 스프라이트·라벨이 맵 위로 삐져나가는 여유

const hash = (x, y) => {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

export class BoardRenderer {
  constructor(canvas, { assets = null } = {}) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d');
    this.assets = assets;
    this.state = null;
    this.view = null;
    this.highlights = new Map(); // tileId -> color
    this.hoverTileId = null;
    this.focusUnitIds = new Set();
    this.tweens = new Map(); // unitId -> {from:{x,y}, to:{x,y}, start, dur}
    this.facing = new Map(); // unitId -> -1(왼쪽) | 1
    this.flashes = new Map(); // unitId -> until(ms)
    this.floats = [];
    this.raf = null;
    this.lastFrame = 0;
    this.layout = null;
    this.staticLayer = null;
  }

  setState(state, view) {
    const mapChanged = this.state?.map !== state?.map;
    this.state = state;
    this.view = view;
    if (mapChanged || !this.layout) this.resize();
    else this.kick();
  }

  // ───────────── 좌표 ─────────────
  resize() {
    if (!this.state) return;
    const dpr = globalThis.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(200, rect.width);
    const h = Math.max(160, rect.height);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    const m = this.state.map;
    const minX = -(m.height - 1) * (TW / 2) - TW / 2;
    const maxX = (m.width - 1) * (TW / 2) + TW / 2;
    const minY = -TH / 2 - HEADROOM;
    const maxY = (m.width - 1 + m.height - 1) * (TH / 2) + TH / 2 + GROUND + 2;
    const pad = 12;
    const scale = Math.min((w - pad * 2) / (maxX - minX), (h - pad * 2) / (maxY - minY));
    this.layout = {
      w, h, dpr, scale, minX, minY,
      ox: (w - (maxX - minX) * scale) / 2, oy: (h - (maxY - minY) * scale) / 2,
      size: TW * scale, // 호환: 타일 한 칸의 화면 폭
    };
    this.buildStaticLayer();
    this.draw();
  }

  /** 격자 (x, y) 의 지면 윗면 중심 (월드) */
  iso(x, y) { return { x: (x - y) * (TW / 2), y: (x + y) * (TH / 2) }; }

  /** 타일 윗면 중심 (월드) */
  tileTop(tileId) {
    const t = this.state.map.tiles[tileId];
    const p = this.iso(t.x, t.y);
    return { x: p.x, y: p.y - BLOCK };
  }

  toScreen(x, y) {
    const L = this.layout;
    return { x: L.ox + (x - L.minX) * L.scale, y: L.oy + (y - L.minY) * L.scale };
  }

  toWorld(sx, sy) {
    const L = this.layout;
    return { x: (sx - L.ox) / L.scale + L.minX, y: (sy - L.oy) / L.scale + L.minY };
  }

  /** 호환용: 타일 윗면 중심의 화면 좌표 */
  tileXY(tileId) { const p = this.tileTop(tileId); return this.toScreen(p.x, p.y); }

  /** 월드 변환을 ctx 에 적용 */
  applyWorld(g, dpr = this.layout.dpr) {
    const L = this.layout;
    g.setTransform(L.scale * dpr, 0, 0, L.scale * dpr, (L.ox - L.minX * L.scale) * dpr, (L.oy - L.minY * L.scale) * dpr);
    g.imageSmoothingEnabled = false;
  }

  tileAt(px, py) {
    if (!this.layout) return null;
    const p = this.toWorld(px, py);
    const tiles = Object.values(this.state.map.tiles).sort((a, b) => (b.x + b.y) - (a.x + a.y));
    const hw = TW / 2 - ISO.INSET;
    const hh = hw / 2;
    for (const t of tiles) {
      const c = this.tileTop(t.id);
      const dx = Math.abs(p.x - c.x) / hw;
      const dy = (p.y - c.y) / hh;
      // 윗면 마름모, 또는 바로 아래 옆면(블록 두께)까지 클릭 허용
      const top = dx + Math.abs(dy) <= 1.05;
      const side = dy > 0 && dy <= 1 + BLOCK / hh && dx + Math.max(0, dy - BLOCK / hh) <= 1;
      if (top || side) return t.id;
    }
    return null;
  }

  unitAt(px, py) {
    if (!this.layout) return null;
    const p = this.toWorld(px, py);
    const list = Object.entries(this.unitPositions()).sort((a, b) => b[1].y - a[1].y);
    for (const [id, u] of list) {
      if (p.x >= u.x - 6 && p.x <= u.x + 6 && p.y >= u.y - 16 && p.y <= u.y + 2) return id;
    }
    return null;
  }

  setHighlights(map) { this.highlights = new Map(map); this.kick(); }
  setFocusUnits(ids) { this.focusUnitIds = new Set(ids); this.kick(); }

  /** 이전 칸 → 새 칸 이동 트윈 (깡충) */
  tweenUnit(unitId, fromTileId, toTileId, durationMs) {
    if (fromTileId == null || toTileId == null || !this.layout) return;
    const a = this.tileTop(fromTileId);
    const b = this.tileTop(toTileId);
    if (b.x !== a.x) this.facing.set(unitId, b.x < a.x ? -1 : 1);
    this.tweens.set(unitId, { from: a, to: b, start: performance.now(), dur: Math.max(1, durationMs) });
    this.kick();
  }

  /** 피격 깜빡임 */
  flashUnit(unitId, ms = 420) {
    this.flashes.set(unitId, performance.now() + ms);
    this.kick();
  }

  popText(tileId, text, color = '#fff') {
    if (tileId == null || !this.layout) return;
    const p = this.tileTop(tileId);
    this.floats.push({ x: p.x, y: p.y - 18, text, color, start: performance.now(), dur: 1100 });
    this.kick();
  }

  /** 애니메이션 루프: 대기 모션이 있으므로 계속 돈다(약 30fps). 탭이 숨겨지면 브라우저가 멈춘다. */
  kick() {
    if (typeof requestAnimationFrame === 'undefined') { this.draw(); return; }
    if (this.raf) return;
    const loop = (t) => {
      if (t - this.lastFrame >= 32) { this.lastFrame = t; this.draw(); }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  // ───────────── 유닛 위치 ─────────────
  unitPositions() {
    const out = {};
    if (!this.view || !this.layout) return out;
    const byTile = {};
    for (const u of Object.values(this.view.units)) if (u.alive) (byTile[u.tileId] ??= []).push(u);
    const now = performance.now();
    for (const [tileId, list] of Object.entries(byTile)) {
      const c = this.tileTop(Number(tileId));
      list.forEach((u, i) => {
        const n = list.length;
        const ang = (i / n) * Math.PI * 2 + Math.PI / 2;
        const rad = n === 1 ? 0 : Math.min(8, 3 + n);
        let x = c.x + Math.cos(ang) * rad;
        let y = c.y + Math.sin(ang) * rad * 0.5 + 1;
        let moving = false;
        const tw = this.tweens.get(u.id);
        if (tw) {
          const k = Math.min(1, (now - tw.start) / tw.dur);
          const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
          const hop = Math.sin(k * Math.PI) * 6;
          x = tw.from.x + (x - tw.from.x) * e;
          y = tw.from.y + (y - tw.from.y) * e;
          out[u.id] = { x, y, hop, moving: true };
          if (k >= 1) this.tweens.delete(u.id);
          moving = true;
        }
        if (!moving) out[u.id] = { x, y, hop: 0, moving: false };
      });
    }
    return out;
  }

  // ───────────── 정적 레이어 ─────────────
  buildStaticLayer() {
    if (typeof document === 'undefined') return;
    const L = this.layout;
    const c = this.staticLayer ?? document.createElement('canvas');
    c.width = this.canvas.width;
    c.height = this.canvas.height;
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, c.width, c.height);
    this.applyWorld(g, L.dpr);
    const m = this.state.map;
    const pathCells = new Set(Object.values(m.tiles).map((t) => `${t.x},${t.y}`));

    // 1) 지면 (풀밭 섬)
    const cells = [];
    for (let y = 0; y < m.height; y++) for (let x = 0; x < m.width; x++) cells.push({ x, y });
    cells.sort((a, b) => a.x + a.y - (b.x + b.y));
    for (const { x, y } of cells) {
      const b = blockSprite('GROUND', { inset: 0, depth: GROUND, variant: Math.floor(hash(x, y) * 3) });
      const p = this.iso(x, y);
      g.drawImage(b.canvas, p.x - b.ax, p.y - b.ay);
    }

    // 2) 다리 (연결선) — 타일보다 먼저
    for (const t of Object.values(m.tiles)) {
      for (const n of t.next) this.drawBridge(g, this.tileTop(t.id), this.tileTop(n), t.next.length > 1);
    }

    // 3) 타일 블록 + 지면 장식 (깊이 순)
    const items = [];
    for (const t of Object.values(m.tiles)) items.push({ d: t.x + t.y, k: 1, t });
    for (const { x, y } of cells) {
      if (pathCells.has(`${x},${y}`)) continue;
      const r = hash(x * 7 + 1, y * 13 + 5);
      const deco = r < 0.22 ? 'bush' : r < 0.32 ? 'rock' : r < 0.6 ? 'flower' : null;
      if (deco) items.push({ d: x + y, k: 0, deco, x, y, r });
    }
    items.sort((a, b) => a.d - b.d || a.k - b.k);
    for (const it of items) {
      if (it.t) this.drawTileBlock(g, it.t);
      else {
        const s = propSprite(it.deco);
        const p = this.iso(it.x, it.y);
        const jx = Math.round((hash(it.x, it.y + 9) - 0.5) * 10);
        const jy = Math.round((hash(it.x + 3, it.y) - 0.5) * 4);
        if (s) g.drawImage(s, p.x + jx - Math.floor(s.width / 2), p.y + jy - s.height + 1);
        if (it.deco === 'flower' && it.r < 0.45) {
          const f = propSprite('flower');
          g.drawImage(f, p.x + jx + 6, p.y + jy - 3);
        }
      }
    }
    this.staticLayer = c;
  }

  drawBridge(g, a, b, branch) {
    const steps = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    for (let i = 0; i <= steps; i++) {
      const x = Math.round(a.x + ((b.x - a.x) * i) / steps);
      const y = Math.round(a.y + ((b.y - a.y) * i) / steps) + 1;
      g.fillStyle = '#1b1426';
      g.fillRect(x - 2, y + 1, 4, 2);
      g.fillStyle = branch ? '#a78bfa' : (i % 3 === 0 ? '#6b4a2b' : '#8b6a43');
      g.fillRect(x - 2, y, 4, 1);
    }
  }

  drawTileBlock(g, t) {
    const p = this.tileTop(t.id);
    const img = this.assets?.tileImage?.(t.type);
    if (img) {
      const w = TW - ISO.INSET * 2;
      g.imageSmoothingEnabled = true;
      g.drawImage(img, p.x - w / 2, p.y - w / 4, w, w / 2 + BLOCK);
      g.imageSmoothingEnabled = false;
      return;
    }
    const b = blockSprite(t.type, { variant: t.id % 3 });
    g.drawImage(b.canvas, p.x - b.ax, p.y - b.ay);
  }

  // ───────────── 프레임 ─────────────
  draw() {
    const g = this.g;
    const L = this.layout;
    if (!this.state || !L) return;
    const now = performance.now();
    const m = this.state.map;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (this.staticLayer) g.drawImage(this.staticLayer, 0, 0);
    this.applyWorld(g);

    // 하이라이트·호버 윤곽 (유닛 아래)
    const outline = (tileId, color, width, glow) => {
      const c = this.tileTop(tileId);
      const hw = TW / 2 - ISO.INSET;
      g.beginPath();
      g.moveTo(c.x, c.y - hw / 2); g.lineTo(c.x + hw, c.y); g.lineTo(c.x, c.y + hw / 2); g.lineTo(c.x - hw, c.y); g.closePath();
      g.shadowColor = color; g.shadowBlur = glow * L.scale * L.dpr;
      g.strokeStyle = color; g.lineWidth = width; g.stroke();
      g.shadowBlur = 0;
    };
    const pulse = 0.5 + 0.5 * Math.sin(now / 180);
    for (const [id, color] of this.highlights) {
      outline(id, color, 1.2, 2 + pulse * 4);
      g.globalAlpha = 0.18 + pulse * 0.12; g.fillStyle = color; g.fill(); g.globalAlpha = 1;
    }
    if (this.hoverTileId != null && m.tiles[this.hoverTileId]) outline(this.hoverTileId, '#f8fafc', 0.8, 0);

    // 워프 연결 (점선 호)
    for (const t of Object.values(m.tiles)) {
      if (t.type !== 'WARP' || !m.tiles[t.value]) continue;
      const a = this.tileTop(t.id);
      const b = this.tileTop(t.value);
      g.strokeStyle = 'rgba(103,232,249,.55)'; g.lineWidth = 1; g.setLineDash([1.5, 2.5]);
      g.lineDashOffset = -now / 60;
      g.beginPath(); g.moveTo(a.x, a.y - 3); g.quadraticCurveTo((a.x + b.x) / 2, Math.min(a.y, b.y) - 26, b.x, b.y - 3); g.stroke();
      g.setLineDash([]);
    }

    // 엔티티 (화면 Y 순)
    const ents = [];
    for (const t of Object.values(m.tiles)) {
      const c = this.tileTop(t.id);
      if (TILE_PROP[t.type]) ents.push({ y: c.y - 0.5, draw: () => this.drawProp(g, t, c, now) });
      if (t.type === 'WARP') ents.push({ y: c.y - 0.5, draw: () => this.drawPortal(g, c, now) });
      if (t.type === 'MONSTER') ents.push({ y: c.y - 0.4, draw: () => this.drawMonster(g, t, c, now) });
    }
    const pos = this.unitPositions();
    for (const u of Object.values(this.view?.units ?? {})) {
      const p = pos[u.id];
      if (p) ents.push({ y: p.y, draw: () => this.drawUnit(g, u, p, now) });
    }
    ents.sort((a, b) => a.y - b.y);
    for (const e of ents) e.draw();

    // ── UI 오버레이 (화면 해상도) ──
    g.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    this.drawOverlay(g, pos, now);
  }

  drawProp(g, t, c, now) {
    const name = TILE_PROP[t.type];
    const s = propSprite(name);
    if (!s) return;
    const bob = name === 'heart' ? Math.round(Math.sin(now / 300 + t.id) * 1) - 4 : 0;
    const dx = name === 'sign' || name.startsWith('flag') ? 4 : 0;
    g.drawImage(s, Math.round(c.x - s.width / 2 + dx), Math.round(c.y - s.height + 2 + bob));
  }

  drawPortal(g, c, now) {
    const n = 14;
    for (let i = 0; i < n; i++) {
      const a = now / 400 + (i / n) * Math.PI * 2;
      const x = Math.round(c.x + Math.cos(a) * 7);
      const y = Math.round(c.y - 6 + Math.sin(a) * 4);
      g.fillStyle = i % 2 ? '#67e8f9' : '#e0f2fe';
      g.fillRect(x, y, 1, 1);
    }
    g.fillStyle = 'rgba(103,232,249,.35)';
    g.beginPath(); g.ellipse(c.x, c.y - 6, 5, 3, 0, 0, Math.PI * 2); g.fill();
  }

  drawMonster(g, t, c, now) {
    const def = this.state.defs.monsters[t.enemy_id];
    if (!def) return;
    const bob = Math.floor(now / 520 + t.id) % 2;
    this.drawSprite(g, { kind: 'MONSTER', id: def.id, look: def.look ?? {}, element: def.element }, c.x, c.y + 1, { flip: true, bob, frame: 'idle' });
  }

  /** 스프라이트 1개: 이미지 에셋 우선, 없으면 픽셀아트 */
  drawSprite(g, who, x, y, { flip = false, bob = 0, frame = 'idle', flash = false } = {}) {
    const img = this.assets?.unitFrame?.(who.id, frame, performance.now());
    const src = img ?? unitSprite(who.look, who.element, frame, { flash });
    if (!src) return;
    const w = 16;
    const h = 16;
    g.save();
    g.translate(Math.round(x), Math.round(y) - bob);
    if (flip) g.scale(-1, 1);
    if (img) {
      g.imageSmoothingEnabled = true;
      g.drawImage(src.image ?? src, ...(src.rect ?? []), -w / 2 - 2, -h - 4, w + 4, h + 4);
      if (flash) { g.globalCompositeOperation = 'lighter'; g.globalAlpha = 0.6; g.drawImage(src.image ?? src, ...(src.rect ?? []), -w / 2 - 2, -h - 4, w + 4, h + 4); }
    } else {
      g.drawImage(src, -w / 2, -h + 1);
    }
    g.restore();
  }

  drawUnit(g, u, p, now) {
    const pi = this.state.playerOrder.indexOf(u.ownerId);
    const color = PLAYER_COLORS[pi % 4];
    // 그림자 + 플레이어 색 고리
    g.fillStyle = 'rgba(0,0,0,.35)';
    g.beginPath(); g.ellipse(p.x, p.y, 6, 2.6, 0, 0, Math.PI * 2); g.fill();
    g.strokeStyle = color; g.lineWidth = 1;
    g.beginPath(); g.ellipse(p.x, p.y, 6, 2.6, 0, 0, Math.PI * 2); g.stroke();
    const def = this.state.defs.characters?.[this.state.units[u.id]?.charId];
    const phase = (u.id.length * 37 + u.id.charCodeAt(u.id.length - 1)) % 7;
    const frame = p.moving && Math.floor(now / 110) % 2 ? 'walk' : 'idle';
    const bob = p.moving ? Math.round(p.hop) : Math.floor(now / 480 + phase) % 2;
    const flash = (this.flashes.get(u.id) ?? 0) > now && Math.floor(now / 70) % 2 === 0;
    const flip = (this.facing.get(u.id) ?? 1) < 0;
    this.drawSprite(g, { kind: 'UNIT', id: def?.id ?? u.id, look: def?.look ?? {}, element: u.element }, p.x, p.y, { flip, bob, frame, flash });
    if (this.state.players[u.ownerId]?.leaderId === u.id) {
      const crown = propSprite('crown');
      if (crown) g.drawImage(crown, Math.round(p.x - 2), Math.round(p.y - 19 - bob));
    }
  }

  drawOverlay(g, pos, now) {
    const L = this.layout;
    const m = this.state.map;
    const fs = Math.max(10, Math.round(L.scale * 3.4));
    g.textAlign = 'center'; g.textBaseline = 'middle';

    // 갈림길 방향 화살표
    for (const t of Object.values(m.tiles)) {
      if (t.next.length < 2) continue;
      const a = this.tileXY(t.id);
      for (const n of t.next) {
        const b = this.tileXY(n);
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        const mx = a.x + (b.x - a.x) * 0.55;
        const my = a.y + (b.y - a.y) * 0.55;
        const r = Math.max(4, L.scale * 1.8);
        g.fillStyle = '#ddd6fe'; g.strokeStyle = '#1b1426'; g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(mx + Math.cos(ang) * r, my + Math.sin(ang) * r);
        g.lineTo(mx + Math.cos(ang + 2.4) * r, my + Math.sin(ang + 2.4) * r);
        g.lineTo(mx + Math.cos(ang - 2.4) * r, my + Math.sin(ang - 2.4) * r);
        g.closePath(); g.stroke(); g.fill();
      }
    }

    // 타일 라벨·수치·번호
    for (const t of Object.values(m.tiles)) {
      const c = this.tileXY(t.id);
      if (t.label && (LABEL_TYPES.includes(t.type) || t.passDamage)) {
        const top = this.toScreen(this.tileTop(t.id).x, this.tileTop(t.id).y - 15);
        pill(g, t.label, top.x, top.y, fs * 0.9, '#e2e8f0', 'rgba(15,23,42,.78)');
      }
      let value = VALUE_TYPES.includes(t.type) && t.value != null ? `${t.type === 'HEAL' ? '+' : t.type === 'DAMAGE' ? '-' : t.type === 'PUSH' ? '«' : '×'}${t.value}` : null;
      if (t.passDamage) value = `${value ?? ''} ⇢-${t.passDamage}`;
      if (value) pill(g, value, c.x + L.scale * 8, c.y + L.scale * 4.5, fs * 0.8, VALUE_COLOR[t.type] ?? '#fff', 'rgba(15,23,42,.72)');
      if (this.hoverTileId === t.id || this.highlights.has(t.id)) {
        g.font = `${Math.round(fs * 0.75)}px system-ui, sans-serif`;
        g.fillStyle = 'rgba(248,250,252,.85)';
        g.fillText(`#${t.id}`, c.x - L.scale * 8, c.y + L.scale * 4.5);
      }
    }

    // 유닛 HP·상태·포커스
    for (const u of Object.values(this.view?.units ?? {})) {
      const p = pos[u.id];
      if (!p) continue;
      const head = this.toScreen(p.x, p.y - 18 - (p.hop || 0));
      const bw = Math.max(16, L.scale * 11);
      const bh = Math.max(3, L.scale * 1.1);
      const pi = this.state.playerOrder.indexOf(u.ownerId);
      g.fillStyle = '#0f172a'; g.fillRect(head.x - bw / 2 - 1, head.y - bh - 1, bw + 2, bh + 2);
      const r = Math.max(0, u.hp / u.maxHp);
      g.fillStyle = r > 0.5 ? '#22c55e' : r > 0.25 ? '#eab308' : '#ef4444';
      g.fillRect(head.x - bw / 2, head.y - bh, bw * r, bh);
      g.fillStyle = PLAYER_COLORS[pi % 4]; g.fillRect(head.x - bw / 2 - 1, head.y - bh - 1, 2, bh + 2);
      if (u.statuses.length) {
        g.font = `${Math.round(fs * 0.85)}px system-ui, sans-serif`;
        g.fillStyle = '#f8fafc';
        g.fillText(u.statuses.map((x) => STATUS_ICON[x] ?? '•').join(''), head.x, head.y - bh - fs * 0.6);
      }
      if (this.focusUnitIds.has(u.id)) {
        const y = head.y - bh - fs * (u.statuses.length ? 1.5 : 0.7) - Math.abs(Math.sin(now / 200)) * L.scale * 2;
        const s = Math.max(5, L.scale * 2);
        g.fillStyle = '#fde047'; g.strokeStyle = '#1b1426'; g.lineWidth = 1.5;
        g.beginPath(); g.moveTo(head.x - s, y - s); g.lineTo(head.x + s, y - s); g.lineTo(head.x, y); g.closePath(); g.stroke(); g.fill();
      }
    }

    // 플로팅 텍스트
    this.floats = this.floats.filter((f) => now - f.start < f.dur);
    for (const f of this.floats) {
      const k = (now - f.start) / f.dur;
      const p = this.toScreen(f.x, f.y - k * 10);
      g.globalAlpha = 1 - k * k;
      g.font = `900 ${Math.round(fs * 1.35)}px system-ui, sans-serif`;
      g.lineWidth = 4; g.strokeStyle = '#1b1426'; g.strokeText(f.text, p.x, p.y);
      g.fillStyle = f.color; g.fillText(f.text, p.x, p.y);
      g.globalAlpha = 1;
    }
  }
}

function pill(g, text, x, y, size, color, bg) {
  g.font = `700 ${Math.round(size)}px system-ui, sans-serif`;
  const w = g.measureText(text).width + size * 0.8;
  const h = size * 1.35;
  g.fillStyle = bg;
  g.beginPath();
  if (g.roundRect) g.roundRect(x - w / 2, y - h / 2, w, h, h / 2); else g.rect(x - w / 2, y - h / 2, w, h);
  g.fill();
  g.fillStyle = color;
  g.fillText(text, x, y + 0.5);
}
