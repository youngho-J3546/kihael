// 2D 캔버스 보드 렌더러: 타일 그래프·연결선·분기 하이라이트·말·상태 아이콘·플로팅 텍스트.
export const TILE_STYLE = {
  START: { color: '#64748b', icon: 'S' }, NORMAL: { color: '#334155', icon: '' }, BRANCH: { color: '#7c3aed', icon: 'Y' },
  HEAL: { color: '#16a34a', icon: '+' }, DAMAGE: { color: '#dc2626', icon: '!' }, TRAP: { color: '#ea580c', icon: '^' },
  CARD_DRAW: { color: '#2563eb', icon: '♦' }, MONSTER: { color: '#9333ea', icon: 'M' }, WARP: { color: '#0891b2', icon: '@' },
  PUSH: { color: '#ca8a04', icon: '«' }, GOAL: { color: '#eab308', icon: '★' },
};
export const PLAYER_COLORS = ['#f43f5e', '#38bdf8', '#a3e635', '#f59e0b'];
export const ELEMENT_COLORS = { FIRE: '#f97316', WATER: '#3b82f6', WIND: '#10b981', EARTH: '#a16207', NEUTRAL: '#94a3b8' };
const STATUS_ICON = { freeze: '❄', stun: '✦', no_move: '⛓', poison: '☠', burn: '♨', slow: '≈', weaken: '↓', vulnerable: '◎', shield: '◈', guard: '▣', rage: '↑', counter: '↺' };

export class BoardRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d');
    this.state = null;
    this.view = null;
    this.highlights = new Map(); // tileId -> color
    this.hoverTileId = null;
    this.focusUnitIds = new Set();
    this.tweens = new Map(); // unitId -> {fromX, fromY, toX, toY, start, dur}
    this.floats = [];
    this.raf = null;
    this.layout = null;
  }

  setState(state, view) {
    this.state = state;
    this.view = view;
    this.resize();
  }

  resize() {
    if (!this.state) return;
    const dpr = globalThis.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(200, rect.width);
    const h = Math.max(160, rect.height);
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const m = this.state.map;
    const cell = Math.min(w / (m.width + 0.6), h / (m.height + 0.6));
    this.layout = { w, h, cell, ox: (w - cell * m.width) / 2 + cell / 2, oy: (h - cell * m.height) / 2 + cell / 2, size: cell * 0.74 };
    this.draw();
  }

  tileXY(tileId) {
    const t = this.state.map.tiles[tileId];
    const L = this.layout;
    return { x: L.ox + t.x * L.cell, y: L.oy + t.y * L.cell };
  }

  tileAt(px, py) {
    if (!this.layout) return null;
    const half = this.layout.size / 2;
    for (const t of Object.values(this.state.map.tiles)) {
      const { x, y } = this.tileXY(t.id);
      if (Math.abs(px - x) <= half && Math.abs(py - y) <= half) return t.id;
    }
    return null;
  }

  unitAt(px, py) {
    for (const [id, p] of Object.entries(this.unitPositions())) {
      if (Math.hypot(px - p.x, py - p.y) <= p.r + 2) return id;
    }
    return null;
  }

  setHighlights(map) { this.highlights = new Map(map); this.kick(); }
  setFocusUnits(ids) { this.focusUnitIds = new Set(ids); this.kick(); }

  /** 뷰 모델 위치 변경 전 호출: 이전 위치 → 새 위치 트윈 */
  tweenUnit(unitId, fromTileId, toTileId, durationMs) {
    if (fromTileId == null || toTileId == null || !this.layout) return;
    const a = this.tileXY(fromTileId);
    const b = this.tileXY(toTileId);
    this.tweens.set(unitId, { fromX: a.x, fromY: a.y, toX: b.x, toY: b.y, start: performance.now(), dur: Math.max(1, durationMs) });
    this.kick();
  }

  popText(tileId, text, color = '#fff') {
    if (tileId == null || !this.layout) return;
    const p = this.tileXY(tileId);
    this.floats.push({ x: p.x, y: p.y - this.layout.size * 0.3, text, color, start: performance.now(), dur: 1100 });
    this.kick();
  }

  kick() {
    if (this.raf || typeof requestAnimationFrame === 'undefined') { this.draw(); return; }
    const loop = () => {
      this.draw();
      const busy = this.tweens.size || this.floats.length || this.highlights.size || this.focusUnitIds.size;
      this.raf = busy ? requestAnimationFrame(loop) : null;
    };
    this.raf = requestAnimationFrame(loop);
  }

  unitPositions() {
    const out = {};
    if (!this.view || !this.layout) return out;
    const byTile = {};
    for (const u of Object.values(this.view.units)) if (u.alive) (byTile[u.tileId] ??= []).push(u);
    const now = performance.now();
    const r = this.layout.size * 0.2;
    for (const [tileId, list] of Object.entries(byTile)) {
      const c = this.tileXY(Number(tileId));
      list.forEach((u, i) => {
        const n = list.length;
        const ang = n === 1 ? 0 : (i / n) * Math.PI * 2 - Math.PI / 2;
        const off = n === 1 ? 0 : this.layout.size * 0.26;
        let x = c.x + Math.cos(ang) * off;
        let y = c.y + Math.sin(ang) * off;
        const tw = this.tweens.get(u.id);
        if (tw) {
          const k = Math.min(1, (now - tw.start) / tw.dur);
          const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
          x = tw.fromX + (x - tw.fromX) * e;
          y = tw.fromY + (y - tw.fromY) * e - Math.sin(k * Math.PI) * r * 1.2;
          if (k >= 1) this.tweens.delete(u.id);
        }
        out[u.id] = { x, y, r };
      });
    }
    return out;
  }

  draw() {
    const g = this.g;
    const L = this.layout;
    if (!this.state || !L) return;
    const m = this.state.map;
    const now = performance.now();
    g.clearRect(0, 0, L.w, L.h);

    // 연결선 + 화살표
    for (const t of Object.values(m.tiles)) {
      const a = this.tileXY(t.id);
      for (const n of t.next) {
        const b = this.tileXY(n);
        const branch = t.next.length > 1;
        g.strokeStyle = branch ? '#a78bfa' : '#475569';
        g.lineWidth = branch ? 3 : 2;
        g.setLineDash(branch ? [6, 4] : []);
        g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
        g.setLineDash([]);
        const ang = Math.atan2(b.y - a.y, b.x - a.x);
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        g.fillStyle = g.strokeStyle;
        g.beginPath();
        g.moveTo(mx + Math.cos(ang) * 7, my + Math.sin(ang) * 7);
        g.lineTo(mx + Math.cos(ang + 2.5) * 7, my + Math.sin(ang + 2.5) * 7);
        g.lineTo(mx + Math.cos(ang - 2.5) * 7, my + Math.sin(ang - 2.5) * 7);
        g.fill();
      }
      if (t.type === 'WARP' && m.tiles[t.value]) {
        const b = this.tileXY(t.value);
        g.strokeStyle = 'rgba(34,211,238,.45)'; g.lineWidth = 2; g.setLineDash([2, 5]);
        g.beginPath(); g.moveTo(a.x, a.y); g.quadraticCurveTo((a.x + b.x) / 2, Math.max(a.y, b.y) + L.cell * 0.9, b.x, b.y); g.stroke();
        g.setLineDash([]);
      }
    }

    // 타일
    const s = L.size;
    for (const t of Object.values(m.tiles)) {
      const { x, y } = this.tileXY(t.id);
      const st = TILE_STYLE[t.type] ?? TILE_STYLE.NORMAL;
      const hl = this.highlights.get(t.id);
      if (hl) {
        const pulse = 0.5 + 0.5 * Math.sin(now / 180);
        g.shadowColor = hl; g.shadowBlur = 12 + pulse * 14;
      }
      roundRect(g, x - s / 2, y - s / 2, s, s, s * 0.18);
      g.fillStyle = st.color; g.fill();
      g.lineWidth = hl ? 3 : this.hoverTileId === t.id ? 2.5 : 1.5;
      g.strokeStyle = hl ?? (this.hoverTileId === t.id ? '#e2e8f0' : 'rgba(255,255,255,.18)');
      g.stroke();
      g.shadowBlur = 0;
      g.fillStyle = 'rgba(255,255,255,.92)';
      g.font = `bold ${Math.round(s * 0.36)}px system-ui, sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      if (st.icon) g.fillText(st.icon, x, y - s * 0.04);
      g.font = `${Math.max(9, Math.round(s * 0.17))}px system-ui, sans-serif`;
      g.fillStyle = 'rgba(255,255,255,.55)';
      const isMonster = t.type === 'MONSTER';
      // 몬스터 칸은 이름이 길어 칸 번호를 위쪽으로 옮긴다
      g.fillText(String(t.id), x + s * 0.32, isMonster ? y - s * 0.34 : y + s * 0.34);
      let value = isMonster ? this.state.defs.monsters[t.enemy_id]?.name
        : t.value != null && ['HEAL', 'DAMAGE', 'PUSH', 'CARD_DRAW'].includes(t.type) ? String(t.value) : null;
      if (t.passDamage) value = `${value ?? ''} ⇢${t.passDamage}`.trim(); // 통과 피해 표시
      if (value) {
        g.fillStyle = 'rgba(255,255,255,.8)';
        g.save();
        const w = g.measureText(value).width, max = s * 0.95;
        if (w > max) { g.translate(x, y + s * 0.34); g.scale(max / w, 1); g.fillText(value, 0, 0); }
        else g.fillText(value, x, y + s * 0.34);
        g.restore();
      }
      if (t.label && (['START', 'GOAL', 'BRANCH', 'WARP'].includes(t.type) || t.passDamage)) {
        g.fillStyle = '#cbd5e1'; g.fillText(t.label, x, y - s * 0.64);
      }
    }

    // 유닛
    const pos = this.unitPositions();
    for (const u of Object.values(this.view?.units ?? {})) {
      const p = pos[u.id];
      if (!p) continue;
      const pi = this.state.playerOrder.indexOf(u.ownerId);
      const isLeader = this.state.players[u.ownerId]?.leaderId === u.id;
      if (this.focusUnitIds.has(u.id)) {
        g.beginPath(); g.arc(p.x, p.y, p.r + 6 + 2 * Math.sin(now / 150), 0, Math.PI * 2);
        g.strokeStyle = '#fde047'; g.lineWidth = 3; g.stroke();
      }
      g.beginPath(); g.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      g.fillStyle = PLAYER_COLORS[pi % 4]; g.fill();
      g.lineWidth = isLeader ? 3 : 1.5; g.strokeStyle = isLeader ? '#fff' : ELEMENT_COLORS[u.element]; g.stroke();
      g.fillStyle = '#0f172a';
      g.font = `bold ${Math.round(p.r * 1.05)}px system-ui, sans-serif`;
      g.fillText(u.name.split(' ').pop()[0], p.x, p.y + 1);
      // HP 바
      const bw = p.r * 2.2;
      g.fillStyle = '#1e293b'; g.fillRect(p.x - bw / 2, p.y + p.r + 2, bw, 4);
      g.fillStyle = u.hp / u.maxHp > 0.5 ? '#22c55e' : u.hp / u.maxHp > 0.25 ? '#eab308' : '#ef4444';
      g.fillRect(p.x - bw / 2, p.y + p.r + 2, bw * Math.max(0, u.hp / u.maxHp), 4);
      if (u.statuses.length) {
        g.font = `${Math.round(p.r * 0.9)}px system-ui, sans-serif`;
        g.fillStyle = '#f8fafc';
        g.fillText(u.statuses.map((x) => STATUS_ICON[x] ?? '•').join(''), p.x, p.y - p.r - 6);
      }
    }

    // 플로팅 텍스트
    this.floats = this.floats.filter((f) => now - f.start < f.dur);
    for (const f of this.floats) {
      const k = (now - f.start) / f.dur;
      g.globalAlpha = 1 - k;
      g.font = `bold ${Math.round(L.size * 0.36)}px system-ui, sans-serif`;
      g.fillStyle = f.color; g.strokeStyle = '#0f172a'; g.lineWidth = 3;
      g.strokeText(f.text, f.x, f.y - k * L.size * 0.6);
      g.fillText(f.text, f.x, f.y - k * L.size * 0.6);
      g.globalAlpha = 1;
    }
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
