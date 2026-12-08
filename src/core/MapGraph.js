// 보드 그래프: 검증, 역방향 인접, GOAL 까지 BFS 거리장, 경로/도달 헬퍼. 상태 비의존 순수 모듈.

export const TILE = Object.freeze({
  START: 'START', NORMAL: 'NORMAL', BRANCH: 'BRANCH', HEAL: 'HEAL', DAMAGE: 'DAMAGE', TRAP: 'TRAP',
  CARD_DRAW: 'CARD_DRAW', MONSTER: 'MONSTER', WARP: 'WARP', PUSH: 'PUSH', GOAL: 'GOAL',
});
export const TILE_TYPES = Object.freeze(Object.values(TILE));

/** 그래프 무결성 분석. errors 는 치명, warnings 는 고립/순환/막다른 길 */
export function analyzeMap(data, { monsterIds = null } = {}) {
  const errors = [];
  const warnings = [];
  if (!data || typeof data !== 'object') return { errors: ['맵 데이터가 객체가 아닙니다'], warnings };
  if (typeof data.mapId !== 'string' || !data.mapId) errors.push('mapId(string) 필수');
  if (typeof data.name !== 'string' || !data.name) errors.push('name(string) 필수');
  if (!Array.isArray(data.tiles) || data.tiles.length === 0) {
    errors.push('tiles[] 필수');
    return { errors, warnings };
  }

  const ids = new Set();
  for (const [i, t] of data.tiles.entries()) {
    const at = `tiles[${i}](id=${t?.id})`;
    if (!Number.isInteger(t?.id)) { errors.push(`${at}: id 는 정수`); continue; }
    if (ids.has(t.id)) errors.push(`${at}: 중복 id`);
    ids.add(t.id);
    if (!TILE_TYPES.includes(t.type)) errors.push(`${at}: 알 수 없는 type "${t.type}"`);
    if (!Number.isFinite(t.x) || !Number.isFinite(t.y)) errors.push(`${at}: x,y 좌표(number) 필수`);
    if (!Array.isArray(t.next) || t.next.some((n) => !Number.isInteger(n))) errors.push(`${at}: next 는 정수 배열`);
  }
  for (const t of data.tiles) {
    if (!Array.isArray(t.next)) continue;
    const at = `tile ${t.id}`;
    for (const n of t.next) if (!ids.has(n)) errors.push(`${at}: 존재하지 않는 next 타일 ${n} 참조`);
    if (new Set(t.next).size !== t.next.length) errors.push(`${at}: next 중복`);
    if (t.type === TILE.BRANCH && t.next.length < 2) errors.push(`${at}: BRANCH 는 next 2개 이상`);
    if (t.type !== TILE.GOAL && t.type !== TILE.BRANCH && t.next.length > 1) warnings.push(`${at}: BRANCH 가 아닌데 분기(next ${t.next.length}개)`);
    if (t.type !== TILE.GOAL && t.next.length === 0) warnings.push(`${at}: 막다른 길 (next 없음)`);
    if (t.type === TILE.WARP && !ids.has(t.value)) errors.push(`${at}: WARP value 가 유효 타일 id 아님`);
    if (t.type === TILE.MONSTER) {
      if (!t.enemy_id) errors.push(`${at}: MONSTER 는 enemy_id 필수`);
      else if (monsterIds && !monsterIds.has(t.enemy_id)) errors.push(`${at}: 알 수 없는 enemy_id "${t.enemy_id}"`);
    }
    if (t.type === TILE.TRAP && t.trap_id && !data.traps?.[t.trap_id]) errors.push(`${at}: 알 수 없는 trap_id "${t.trap_id}"`);
    if (t.passDamage != null && !(Number.isInteger(t.passDamage) && t.passDamage >= 0)) errors.push(`${at}: passDamage 는 0 이상 정수`);
    if ([TILE.HEAL, TILE.DAMAGE, TILE.PUSH, TILE.CARD_DRAW].includes(t.type) && t.value != null && !(Number.isInteger(t.value) && t.value >= 0)) {
      errors.push(`${at}: value 는 0 이상 정수`);
    }
  }
  const byId = Object.fromEntries(data.tiles.map((t) => [t.id, t]));
  if (!ids.has(data.startTileId)) errors.push(`startTileId ${data.startTileId} 타일이 없습니다`);
  else if (byId[data.startTileId].type !== TILE.START) warnings.push(`startTileId ${data.startTileId} 의 type 이 START 가 아님`);
  if (!ids.has(data.goalTileId)) errors.push(`goalTileId ${data.goalTileId} 타일이 없습니다`);
  else if (byId[data.goalTileId].type !== TILE.GOAL) errors.push(`goalTileId ${data.goalTileId} 의 type 이 GOAL 이 아님`);
  if (errors.length) return { errors, warnings };

  // 고립: START 에서 도달 불가 / 무한루프: GOAL 로 빠져나갈 수 없는 타일
  const built = buildGraph(data);
  const reach = forwardDistances(built, data.startTileId);
  for (const id of ids) {
    if (reach[id] == null) warnings.push(`tile ${id}: START 에서 도달 불가 (고립)`);
    else if (built.distanceToGoal[id] == null) warnings.push(`tile ${id}: GOAL 로 갈 수 없음 (막다른 길/무한 루프 위험)`);
  }
  for (const scc of stronglyConnected(built)) {
    warnings.push(`순환 구간 감지: [${scc.join(', ')}] (maxStepsPerTurn 가드 적용)`);
  }
  return { errors, warnings };
}

function buildGraph(data) {
  const tiles = {};
  const prev = {};
  for (const t of data.tiles) {
    tiles[t.id] = { ...t, next: [...t.next] };
    prev[t.id] = [];
  }
  for (const t of data.tiles) for (const n of t.next) if (!prev[n].includes(t.id)) prev[n].push(t.id);
  const goalTileIds = data.tiles.filter((t) => t.type === TILE.GOAL).map((t) => t.id);
  return { tiles, prev, goalTileIds, distanceToGoal: computeDistanceField(tiles, prev, goalTileIds) };
}

/** 검증 후 런타임 맵 객체 생성. 오류 시 throw */
export function buildMap(data, opts) {
  const { errors, warnings } = analyzeMap(data, opts);
  if (errors.length) throw new Error(`Invalid map "${data?.mapId}":\n- ${errors.join('\n- ')}`);
  const g = buildGraph(data);
  return {
    id: data.mapId,
    name: data.name,
    width: data.width ?? Math.max(...data.tiles.map((t) => t.x)) + 1,
    height: data.height ?? Math.max(...data.tiles.map((t) => t.y)) + 1,
    startTileId: data.startTileId,
    goalTileId: data.goalTileId,
    goalTileIds: g.goalTileIds,
    tiles: g.tiles,
    prev: g.prev,
    distanceToGoal: g.distanceToGoal,
    traps: structuredClone(data.traps ?? {}),
    warnings,
  };
}

/** 역방향 BFS: 각 타일에서 가장 가까운 GOAL 까지의 최단 타일 수. 도달 불가 = null */
export function computeDistanceField(tiles, prev, goalIds) {
  const dist = Object.fromEntries(Object.keys(tiles).map((id) => [id, null]));
  const queue = [];
  for (const g of goalIds) { dist[g] = 0; queue.push(g); }
  for (let h = 0; h < queue.length; h++) {
    const cur = queue[h];
    for (const p of prev[cur] ?? []) {
      if (dist[p] == null) { dist[p] = dist[cur] + 1; queue.push(p); }
    }
  }
  return dist;
}

export const distanceToGoal = (map, tileId) => map.distanceToGoal[tileId] ?? null;
export const isGoal = (map, tileId) => map.tiles[tileId]?.type === TILE.GOAL;
export const nextTilesOf = (map, tileId) => (map.tiles[tileId]?.next ?? []).filter((n) => map.tiles[n]);

/** 정방향 BFS 거리 */
export function forwardDistances(map, fromId) {
  const dist = { [fromId]: 0 };
  const queue = [fromId];
  for (let h = 0; h < queue.length; h++) {
    const cur = queue[h];
    for (const n of map.tiles[cur]?.next ?? []) {
      if (dist[n] == null) { dist[n] = dist[cur] + 1; queue.push(n); }
    }
  }
  return dist;
}

/** GOAL 방향 최적의 다음 칸 (동거리면 next 순서 우선) */
export function nextStepTowardGoal(map, fromId) {
  let best = null;
  for (const n of nextTilesOf(map, fromId)) {
    const d = map.distanceToGoal[n];
    if (d == null) continue;
    if (best == null || d < map.distanceToGoal[best]) best = n;
  }
  return best ?? nextTilesOf(map, fromId)[0] ?? null;
}

export function shortestPathToGoal(map, fromId) {
  const path = [];
  let cur = fromId;
  const guard = Object.keys(map.tiles).length + 1;
  while (!isGoal(map, cur) && path.length < guard) {
    const n = nextStepTowardGoal(map, cur);
    if (n == null || map.distanceToGoal[n] == null) return null;
    path.push(n);
    cur = n;
  }
  return isGoal(map, cur) ? path : null;
}

/** 정확히 steps 칸 이동 시 착지 가능한 타일 집합 (GOAL 은 도중에 멈춤) */
export function landingTiles(map, fromId, steps) {
  let frontier = new Set([fromId]);
  const landed = new Set();
  for (let i = 0; i < steps; i++) {
    const nextFrontier = new Set();
    for (const id of frontier) {
      const nexts = nextTilesOf(map, id);
      if (!nexts.length) landed.add(id);
      for (const n of nexts) (isGoal(map, n) ? landed : nextFrontier).add(n);
    }
    frontier = nextFrontier;
  }
  for (const id of frontier) landed.add(id);
  return landed;
}

/** 1..maxSteps 칸 이내 정방향 도달 타일 */
export function reachableWithin(map, fromId, maxSteps) {
  const d = forwardDistances(map, fromId);
  return Object.entries(d).filter(([, v]) => v > 0 && v <= maxSteps).map(([k]) => Number(k));
}

const DIRS = ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'];
export function directionOf(map, fromId, toId) {
  const a = map.tiles[fromId];
  const b = map.tiles[toId];
  if (!a || !b) return null;
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  return DIRS[(Math.round(ang / (Math.PI / 4)) + 8) % 8];
}

/** Tarjan SCC: 크기 2 이상 또는 self-loop 인 순환 구간 */
export function stronglyConnected(map) {
  let index = 0;
  const idx = {}, low = {}, onStack = {}, stack = [], out = [];
  const visit = (v) => {
    idx[v] = low[v] = index++;
    stack.push(v); onStack[v] = true;
    for (const w of map.tiles[v].next) {
      if (idx[w] == null) { visit(w); low[v] = Math.min(low[v], low[w]); }
      else if (onStack[w]) low[v] = Math.min(low[v], idx[w]);
    }
    if (low[v] === idx[v]) {
      const comp = [];
      let w;
      do { w = stack.pop(); onStack[w] = false; comp.push(Number(w)); } while (w !== v);
      if (comp.length > 1 || map.tiles[v].next.includes(Number(v))) out.push(comp.sort((a, b) => a - b));
    }
  };
  for (const id of Object.keys(map.tiles)) if (idx[id] == null) visit(id);
  return out;
}
