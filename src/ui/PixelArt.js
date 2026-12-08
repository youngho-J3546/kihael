// 픽셀아트 스프라이트: 문자열 도트맵 + 팔레트 → 오프스크린 캔버스 (캐시).
// 모든 그림은 오리지널. 캐릭터 외형은 data/characters.json·monsters.json 의 `look` 필드로 조합한다
// (look 이 없으면 속성 기본값). 이미지 에셋이 등록돼 있으면 AssetStore 가 이를 대신한다.

const OUTLINE = '#1b1426';

/** 16×16 기본 몸 (치비 비율). o 외곽선 s 피부 S 피부 그늘 e 눈 c/C 옷 a 벨트 p 바지 b 신발 */
const BASE = [
  '................',
  '................',
  '................',
  '.....oooooo.....',
  '....osssssso....',
  '...osssssssso...',
  '...osssssssso...',
  '...ossessesso...',
  '...ossessesso...',
  '...oSssssssSo...',
  '....oooooooo....',
  '...o' + 'cccccccc' + 'o...',
  '..oscCccccCcso..',
  '...oaaaaaaaao...',
  '....oppooppo....',
  '....obboobbo....',
];
const LEGS_WALK = ['...oppo..oppo...', '...obbo..obbo...'];

/** 머리 장식 (y0 부터 덮어쓰기, '.' 투명) */
const HEADS = {
  hair: [1, [
    '................',
    '.....oooooo.....',
    '....ohhhhhho....',
    '...ohhhhhhhho...',
    '...ohhhhhhhho...',
    '...ohh....hho...',
    '...oh......ho...',
  ]],
  helm: [1, [
    '.......oo.......',
    '.....ooaaoo.....',
    '....ommmmmmo....',
    '...ommmmmmmmo...',
    '...omMMMMMMmo...',
    '...omMeMMeMmo...',
    '...ommmmmmmmo...',
    '...ommmmmmmmo...',
    '...oMmmmmmmMo...',
  ]],
  hood: [2, [
    '.....oooooo.....',
    '....ohhhhhhoo...',
    '...ohhhhhhhhHo..',
    '...ohhhhhhhho...',
    '...ohs....sho...',
    '...oh......ho...',
    '...oh......ho...',
    '...oH......Ho...',
  ]],
  wizard: [0, [
    '........oo......',
    '.......ohho.....',
    '......ohhhho....',
    '.....ohhhhho....',
    '..oooHHHHHHooo..',
    '.ohhhhhhhhhhhho.',
    '..oo........oo..',
    '................',
    '................',
    '...oSwwwwwwSo...',
    '....owwwwwwo....',
    '.....owwwwo.....',
  ]],
  veil: [2, [
    '.....oooooo.....',
    '....owwwwwwo....',
    '...owaaggaawo...',
    '...owwwwwwwwo...',
    '...ow......wo...',
    '...ow......wo...',
    '..ow........wo..',
    '..ow........wo..',
    '..owo......owo..',
  ]],
  finhelm: [1, [
    '........oo......',
    '......ooxxo.....',
    '....ommmmmmo....',
    '...ommmmmmmmo...',
    '...oMMMMMMMMo...',
    '...om......mo...',
    '...om......mo...',
    '...oM......Mo...',
  ]],
  widehat: [2, [
    '.....oooooo.....',
    '....ohhhhhho....',
    '....oHHHHHHo....',
    '.oooohhhhhhoooo.',
    '.ohhhhhhhhhhhho.',
    '..oo........oo..',
  ]],
  ninja: [3, [
    '....ohhhhhho....',
    '...ohhhhhhhhoo..',
    '...oaaaaaaaaaao.',
    '...ohh....hho.ao',
    '................',
    '................',
    '...occcccccco...',
  ]],
  goggles: [1, [
    '......o..o......',
    '.....ohoohoo....',
    '....ohhhhhhho...',
    '...ohhhhhhhhho..',
    '...oMggMMggMo...',
    '...oh......ho...',
  ]],
  bald: [4, [
    '....oswsssso....',
    '................',
    '................',
    '................',
    '................',
    '................',
    '................',
    '...ocgcgcgcgo...',
  ]],
  captain: [2, [
    '....oooooooo....',
    '...ohhhhhhhho...',
    '..ohhhhaahhhho..',
    '.oooooooooooooo.',
    '...oH......Ho...',
    '................',
    '................',
    '...oSsHHHHsSo...',
  ]],
  ears: [5, [
    '.o............o.',
    'oSo..........oSo',
    '.oo..........oo.',
  ]],
  horns: [1, [
    '...o........o...',
    '...ow......wo...',
    '....ow....wo....',
  ]],
};

/** 손에 든 물건: [x0, y0, rows] */
const ITEMS = {
  none: null,
  shield: [0, 9, ['.ooo.', 'omMmo', 'omgmo', 'omMmo', '.omo.', '..o..']],
  staff: [12, 3, ['.o.', 'ogo', 'ogo', '.o.', '.x.', '.x.', '.x.', '.x.', '.x.', '.x.', '.x.', '.X.']],
  bow: [11, 7, ['xx..', 'w.x.', 'w..x', 'w..x', 'w..x', 'w.x.', 'xx..']],
  lance: [12, 1, ['.o.', 'omo', 'omo', '.a.', '.x.', '.x.', '.x.', '.x.', '.x.', '.x.', '.x.', '.x.', '.x.', '.X.']],
  dagger: [12, 8, ['...m', '..m.', '.a..', 'x...']],
  gun: [10, 10, ['.MMMMm', 'MMxx..', '..x...']],
  lantern: [12, 9, ['.m.', 'omo', 'ogo', 'ogo', 'omo']],
  drum: [5, 11, ['owwwwo', 'oaxaxo', 'oaxaxo', 'oooooo']],
  club: [12, 7, ['.oo.', 'oXXo', 'oXXo', '.xo.', '.x..', '.x..']],
  flame: [12, 9, ['.g.', 'ggg', '.g.']],
  wings: [0, 9, ['o..............o', 'Co............oC', 'CCo..........oCC', 'Co............oC']],
};

/** 몬스터 전용 몸 (BASE 대신) */
const BODIES = {
  slime: [
    '................',
    '................',
    '................',
    '................',
    '................',
    '................',
    '................',
    '......oooo......',
    '....oocccwoo....',
    '...occcccwwco...',
    '..occcccccccco..',
    '..occeccccecco..',
    '.occcccccccccco.',
    '.oCccccccccccCo.',
    '..oCCCCCCCCCCo..',
    '...oooooooooo...',
  ],
  golem: [
    '................',
    '....oooooooo....',
    '...ommmmmmmmo...',
    '...omgmmmmgmo...',
    '...oMmmmmmmMo...',
    '.oooMMMMMMMMooo.',
    'ommmommmmmmommmo',
    'ommmommgmmmommmo',
    'oMmmommmmmmommMo',
    'oMmmoMMMMMMommMo',
    'ommmoommmmoommmo',
    '.ooo.ommmmo.ooo.',
    '.....ommmmo.....',
    '....ommoommo....',
    '....oMMooMMo....',
    '....oooooooo....',
  ],
};

const ELEMENT_LOOK = {
  FIRE: { cloth: '#dc2626', hair: '#7c2d12' }, WATER: { cloth: '#2563eb', hair: '#1e3a8a' },
  WIND: { cloth: '#16a34a', hair: '#365314' }, EARTH: { cloth: '#a16207', hair: '#422006' },
  NEUTRAL: { cloth: '#64748b', hair: '#27272a' },
};

const shade = (hex, k) => {
  const n = parseInt(hex.slice(1), 16);
  const f = (v) => Math.max(0, Math.min(255, Math.round(v * k)));
  return `#${[(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => f(v).toString(16).padStart(2, '0')).join('')}`;
};

/** look → 팔레트 */
export function paletteFor(look = {}, element = 'NEUTRAL') {
  const base = ELEMENT_LOOK[element] ?? ELEMENT_LOOK.NEUTRAL;
  const cloth = look.cloth ?? base.cloth;
  const hair = look.hair ?? base.hair;
  const skin = look.skin ?? '#f5c9a0';
  const metal = look.metal ?? '#cbd5e1';
  const item = look.itemColor ?? '#8b5a2b';
  return {
    o: OUTLINE, e: look.eye ?? OUTLINE, w: '#f1f5f9',
    s: skin, S: shade(skin, 0.82), h: hair, H: shade(hair, 0.7),
    c: cloth, C: shade(cloth, 0.72), a: look.accent ?? '#facc15',
    p: look.pants ?? '#3f3f46', b: look.boots ?? '#5b3a1e',
    m: metal, M: shade(metal, 0.65), x: item, X: shade(item, 0.65), g: look.glow ?? '#fde047',
    l: shade(cloth, 1.25),
  };
}

const overlay = (grid, rows, x0, y0) => {
  rows.forEach((row, dy) => {
    const y = y0 + dy;
    if (y < 0 || y >= grid.length) return;
    for (let dx = 0; dx < row.length; dx++) {
      const ch = row[dx];
      const x = x0 + dx;
      if (ch !== '.' && x >= 0 && x < 16) grid[y][x] = ch === '_' ? '.' : ch;
    }
  });
};

/** look + 프레임 → 16×16 문자 격자 */
export function composeRows(look = {}, frame = 'idle') {
  const body = BODIES[look.body] ?? BASE;
  const grid = body.map((r) => r.padEnd(16, '.').slice(0, 16).split(''));
  if (!BODIES[look.body]) {
    if (frame === 'walk') { grid[14] = LEGS_WALK[0].split(''); grid[15] = LEGS_WALK[1].split(''); }
    for (const key of [].concat(look.head ?? 'hair')) {
      const h = HEADS[key];
      if (h) overlay(grid, h[1], 0, h[0]);
    }
  }
  for (const key of [].concat(look.item ?? 'none')) {
    const it = ITEMS[key];
    if (it) overlay(grid, it[2], it[0], it[1]);
  }
  return grid.map((r) => r.join(''));
}

const hasDOM = () => typeof document !== 'undefined';
const makeCanvas = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};

/** 문자 격자 → 캔버스. flash=true 면 흰 실루엣 (피격 연출) */
export function rasterize(rows, palette, { flash = false } = {}) {
  const h = rows.length;
  const w = Math.max(...rows.map((r) => r.length));
  const c = makeCanvas(w, h);
  const g = c.getContext('2d');
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const ch = row[x];
      if (ch === '.') continue;
      g.fillStyle = flash ? (ch === 'o' ? '#ffffff' : '#fef2f2') : (palette[ch] ?? '#ff00ff');
      g.fillRect(x, y, 1, 1);
    }
  });
  return c;
}

const spriteCache = new Map();
/** 캐릭터/몬스터 스프라이트 (16×16 캔버스) */
export function unitSprite(look, element, frame = 'idle', opts = {}) {
  if (!hasDOM()) return null;
  const key = `${JSON.stringify(look)}|${element}|${frame}|${opts.flash ? 1 : 0}`;
  if (!spriteCache.has(key)) spriteCache.set(key, rasterize(composeRows(look, frame), paletteFor(look, element), opts));
  return spriteCache.get(key);
}

/** HUD·설정·전투 모달용 초상 (data URL, 확대·크롭) */
const portraitCache = new Map();
export function portraitURL(look, element, scale = 3) {
  if (!hasDOM()) return '';
  const key = `${JSON.stringify(look)}|${element}|${scale}`;
  if (!portraitCache.has(key)) {
    const src = unitSprite(look, element);
    const c = makeCanvas(16 * scale, 16 * scale);
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.drawImage(src, 0, 0, 16 * scale, 16 * scale);
    portraitCache.set(key, c.toDataURL());
  }
  return portraitCache.get(key);
}

// ───────────────────────── 보드 소품 ─────────────────────────
const PROPS = {
  chest: [{ x: '#b45309', X: '#78350f', a: '#fbbf24', g: '#fef3c7' }, [
    '.oooooooo.',
    'oxxxxxxxxo',
    'oaaaagaaao',
    'oxxxxxxxxo',
    'oXXXXXXXXo',
    'oooooooooo',
  ]],
  heart: [{ r: '#f43f5e', w: '#fecdd3' }, [
    '.oo.oo.',
    'orwrrro',
    'orrrrro',
    '.orrro.',
    '..oro..',
    '...o...',
  ]],
  spikes: [{ m: '#e2e8f0', M: '#64748b' }, [
    '..m...m...m..',
    '.mMm.mMm.mMm.',
    'ooooooooooooo',
  ]],
  sign: [{ x: '#a16207', X: '#713f12', w: '#fef3c7' }, [
    'ooooo..',
    'oxwwxo.',
    'oxxxxxo',
    'oooxoo.',
    '..oxo..',
    '..oxo..',
    '..oXo..',
  ]],
  flagStart: [{ m: '#94a3b8', M: '#475569', x: '#38bdf8', X: '#0369a1' }, [
    'm.......',
    'mxxxxxo.',
    'mxXXxxxo',
    'mxxxxxo.',
    'm.......',
    'm.......',
    'm.......',
    'M.......',
  ]],
  flagGoal: [{ m: '#fde68a', M: '#b45309', x: '#ef4444', X: '#fbbf24' }, [
    'm.......',
    'mxxxxxo.',
    'mxXXxxxo',
    'mxxxxxo.',
    'm.......',
    'm.......',
    'm.......',
    'M.......',
  ]],
  crown: [{ a: '#facc15', g: '#f43f5e' }, ['a.a.a', 'agaga', 'aaaaa']],
  rock: [{ m: '#9ca3af', M: '#6b7280' }, ['.ooo.', 'ommMo', 'oMMMo', '.ooo.']],
  bush: [{ c: '#15803d', C: '#14532d', l: '#4ade80' }, ['.ooo..', 'olccoo', 'occcCo', 'oCCCCo', '.oooo.']],
  flower: [{ r: '#f472b6', a: '#facc15', c: '#16a34a' }, ['.r.', 'rar', '.c.']],
};
const propCache = new Map();
export function propSprite(name) {
  if (!hasDOM() || !PROPS[name]) return null;
  if (!propCache.has(name)) {
    const [pal, rows] = PROPS[name];
    propCache.set(name, rasterize(rows, { o: OUTLINE, ...pal }));
  }
  return propCache.get(name);
}

// ───────────────────────── 쿼터뷰 타일 ─────────────────────────
export const ISO = { TW: 32, TH: 16, INSET: 2, BLOCK: 5, GROUND: 7 };

/** 타일 종류별 윗면 팔레트 [기본, 어두움, 밝음] + 패턴 */
export const TILE_LOOK = {
  NORMAL: { top: ['#b9a585', '#9c8a6c', '#d2c19f'], side: '#6b5a44', pattern: 'cobble' },
  START: { top: ['#94a3b8', '#7a889c', '#b7c3d1'], side: '#4b5563', pattern: 'slab' },
  BRANCH: { top: ['#b8a2d8', '#9a84bc', '#d4c2ee'], side: '#5b4a77', pattern: 'cobble' },
  HEAL: { top: ['#4ade80', '#22a55a', '#86efac'], side: '#3f6b2a', pattern: 'grass' },
  DAMAGE: { top: ['#7f1d1d', '#5b1414', '#f97316'], side: '#3b0d0d', pattern: 'lava' },
  TRAP: { top: ['#a3907a', '#857360', '#c1ae96'], side: '#5d4c3b', pattern: 'cobble' },
  CARD_DRAW: { top: ['#93b4e6', '#7595c9', '#bcd3f5'], side: '#3d5a87', pattern: 'slab' },
  MONSTER: { top: ['#6d5a8a', '#56466e', '#8d79ab'], side: '#352a46', pattern: 'cobble' },
  WARP: { top: ['#22d3ee', '#0e9fb8', '#a5f3fc'], side: '#155e75', pattern: 'crystal' },
  PUSH: { top: ['#e8cf8f', '#c9ad6b', '#f6e6b8'], side: '#8a6d3b', pattern: 'wind' },
  GOAL: { top: ['#facc15', '#d4a20c', '#fef08a'], side: '#8a6508', pattern: 'checker' },
  GROUND: { top: ['#3f7d3a', '#346a30', '#4d9146'], side: '#5a3d24', pattern: 'grass' },
};

const hash = (x, y, k = 0) => {
  let h = (x * 374761393 + y * 668265263 + k * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

function patternShade(pattern, px, py, w, h) {
  const n = hash(px, py, 7);
  switch (pattern) {
    case 'cobble': {
      // 엇갈린 벽돌 줄눈 → 돌길 느낌
      const row = Math.floor(py / 3);
      const col = Math.floor((px + (row % 2) * 3) / 6);
      if (py % 3 === 0 || (px + (row % 2) * 3) % 6 === 0) return 1;
      return hash(col, row, 3) > 0.7 ? 2 : n > 0.85 ? 1 : 0;
    }
    case 'slab': return (px + py * 2) % 12 === 0 ? 1 : n > 0.9 ? 2 : 0;
    case 'grass': return n > 0.82 ? 2 : n < 0.18 ? 1 : 0;
    case 'lava': return (Math.abs(((px * 3 + py * 5) % 17) - 8) < 1 || hash(px >> 2, py >> 1, 9) > 0.86) ? 2 : n > 0.6 ? 1 : 0;
    case 'crystal': return ((px + py) % 6 === 0) ? 2 : ((px - py + 64) % 6 === 0 ? 1 : 0);
    case 'wind': {
      // 진행 방향 화살표 무늬 («)
      const cx = px - w / 2;
      const cy = py - h / 2;
      return Math.abs(Math.abs(cy) * 2 - (cx + 4)) < 1.2 || Math.abs(Math.abs(cy) * 2 - (cx - 3)) < 1.2 ? 2 : n > 0.9 ? 1 : 0;
    }
    case 'checker': return ((Math.floor(px / 4) + Math.floor(py / 2)) % 2) ? 1 : n > 0.9 ? 2 : 0;
    default: return 0;
  }
}

/**
 * 블록 타일 캔버스: 윗면 마름모(w×h) + 좌/우 옆면(depth).
 * 반환 {canvas, ax, ay}: (ax, ay) = 윗면 중심 기준 앵커.
 */
const blockCache = new Map();
export function blockSprite(type, { inset = ISO.INSET, depth = ISO.BLOCK, variant = 0 } = {}) {
  if (!hasDOM()) return null;
  const key = `${type}|${inset}|${depth}|${variant}`;
  if (blockCache.has(key)) return blockCache.get(key);
  const look = TILE_LOOK[type] ?? TILE_LOOK.NORMAL;
  const w = ISO.TW - inset * 2;
  const h = w / 2;
  const c = makeCanvas(w, h + depth + 1);
  const g = c.getContext('2d');
  const inside = (px, py) => Math.abs(px + 0.5 - w / 2) / (w / 2) + Math.abs(py + 0.5 - h / 2) / (h / 2) <= 1.0001;
  // 옆면: 윗면 아래쪽 테두리를 depth 만큼 내려 채움
  for (let px = 0; px < w; px++) {
    let bottom = -1;
    for (let py = h - 1; py >= 0; py--) if (inside(px, py)) { bottom = py; break; }
    if (bottom < 0) continue;
    const left = px < w / 2;
    for (let d = 1; d <= depth; d++) {
      const base = left ? shade(look.side, 1.1) : shade(look.side, 0.8);
      const brick = (d % 3 === 0 || (px + (Math.floor(d / 3) % 2) * 2) % 5 === 0) ? shade(base, 0.82) : base;
      g.fillStyle = d === depth ? OUTLINE : brick;
      g.fillRect(px, bottom + d, 1, 1);
    }
  }
  // 윗면
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      if (!inside(px, py)) continue;
      const edgeTop = !inside(px, py - 1) || !inside(px - 1, py) || !inside(px + 1, py);
      const edgeBottom = !inside(px, py + 1);
      let col = look.top[patternShade(look.pattern, px + variant * 5, py + variant * 3, w, h)];
      if (edgeTop && py < h / 2) col = look.top[2];
      if (edgeBottom) col = shade(look.top[1], 0.85);
      g.fillStyle = col;
      g.fillRect(px, py, 1, 1);
    }
  }
  const out = { canvas: c, ax: w / 2, ay: h / 2 };
  blockCache.set(key, out);
  return out;
}
