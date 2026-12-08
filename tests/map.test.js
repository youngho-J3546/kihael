// [3/10] 맵 그래프 · 분기 · 순환 · 결승점
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMap, analyzeMap, shortestPathToGoal, landingTiles, stronglyConnected } from '../src/core/MapGraph.js';
import { startMove, chooseBranch, pushBack } from '../src/core/MoveEngine.js';
import { loadBundle, makeState, mutate, types } from './helpers.js';

const map01 = () => loadBundle().map; // 픽스처: map_short (구 map_01 배치, 칸 번호 고정)

test('map_short(픽스처): 무결성 통과 + 순환/분기 포함', () => {
  const { errors, warnings } = analyzeMap(map01());
  assert.deepEqual(errors, []);
  const m = buildMap(map01());
  assert.deepEqual(stronglyConnected(m), [[16, 20, 21, 22]]);
  assert.ok(warnings.some((w) => w.includes('순환')));
});

test('BFS 최단 거리: GOAL=0, 분기점은 짧은 쪽 기준', () => {
  const m = buildMap(map01());
  assert.equal(m.distanceToGoal[25], 0);
  assert.equal(m.distanceToGoal[24], 1);
  assert.equal(m.distanceToGoal[16], 6); // 16→17→18→19→23→24→25
  assert.equal(m.distanceToGoal[5], 12); // 숲길 5→6→7→8→9→15 (5) + 15→16 (1) + 16→GOAL (6)
  assert.equal(m.distanceToGoal[10], 12); // 해안길 10→11→12→13→14→15 (5) + 7 (워프 효과는 거리 계산에서 제외)
  assert.equal(m.distanceToGoal[0], 17);
  assert.deepEqual(shortestPathToGoal(m, 15), [16, 17, 18, 19, 23, 24, 25]);
});

test('무결성 오류: 존재하지 않는 next / BRANCH next 부족 / goal 타입 불일치', () => {
  const bad = map01();
  bad.tiles[1].next = [999];
  bad.tiles[5].next = [6];
  bad.goalTileId = 24;
  const { errors } = analyzeMap(bad);
  assert.ok(errors.some((e) => e.includes('999')));
  assert.ok(errors.some((e) => e.includes('BRANCH')));
  assert.ok(errors.some((e) => e.includes('GOAL 이 아님')));
});

test('분기점 도달 시 BRANCH_CHOICE 반환 → 선택 경로로 계속 이동', () => {
  let s = makeState();
  s = mutate(s, (x) => { x.units['P1:0'].currentTileId = 4; });
  let r = startMove(s, 'P1:0', 3); // 4→5(분기)
  assert.equal(r.value, 'AWAIT_INPUT');
  const p = r.state.turnCtx.move.pending;
  assert.equal(p.kind, 'BRANCH_CHOICE');
  assert.deepEqual(p.options.map((o) => o.tileId), [6, 10]);
  assert.equal(p.options[1].label, '해안길(우회·안전)');
  r = chooseBranch(r.state, 10);
  assert.equal(r.value, 'ARRIVED');
  assert.equal(r.state.units['P1:0'].currentTileId, 11);
});

test('분기 폴백: 선택 없음 → next[0], 후보 밖 → 오류', () => {
  let s = mutate(makeState(), (x) => { x.units['P1:0'].currentTileId = 5; });
  let r = startMove(s, 'P1:0', 1);
  const bad = chooseBranch(r.state, 99);
  assert.equal(bad.value, 'INVALID_BRANCH_OPTION');
  r = chooseBranch(r.state, undefined);
  assert.ok(types(r.events).includes('BRANCH_FALLBACK'));
  assert.equal(r.state.units['P1:0'].currentTileId, 6);
});

test('순환 루프: 같은 타일 재방문 감지 + 최대 스텝 가드로 정지', () => {
  const loop = {
    mapId: 'loop', name: 'loop', startTileId: 0, goalTileId: 9, traps: {},
    tiles: [
      { id: 0, x: 0, y: 0, type: 'START', next: [1] },
      { id: 1, x: 1, y: 0, type: 'NORMAL', next: [2] },
      { id: 2, x: 2, y: 0, type: 'NORMAL', next: [3] },
      { id: 3, x: 2, y: 1, type: 'NORMAL', next: [1] },
      { id: 9, x: 5, y: 5, type: 'GOAL', next: [] },
    ],
  };
  const { warnings } = analyzeMap(loop);
  assert.ok(warnings.some((w) => w.includes('GOAL 로 갈 수 없음')));
  const s = makeState({ map: loop, rules: { move: { maxStepsPerTurn: 10, historyLimit: 32, passEncounter: true } } });
  const r = startMove(s, 'P1:0', 50);
  assert.equal(r.value, 'ARRIVED');
  assert.equal(r.state.turnCtx.move.steps, 10);
  assert.ok(types(r.events).includes('LOOP_DETECTED'));
  assert.ok(types(r.events).includes('MOVE_GUARD_HALT'));
});

test('맵 순환 구간(수련장)을 돌아 분기점 재방문 시 다시 선택 요청', () => {
  let s = mutate(makeState(), (x) => { x.units['P1:0'].currentTileId = 15; });
  let r = startMove(s, 'P1:0', 6); // 15→16(분기)
  r = chooseBranch(r.state, 20); // 20→21→22→16(분기 재방문)
  assert.equal(r.value, 'AWAIT_INPUT');
  assert.equal(r.state.turnCtx.move.pending.fromTileId, 16);
  assert.ok(types(r.events).includes('LOOP_DETECTED'));
  r = chooseBranch(r.state, 17);
  assert.equal(r.state.units['P1:0'].currentTileId, 17);
});

test('결승점 통과: 이동력이 남아도 GOAL_REACHED 후 종료', () => {
  const s = mutate(makeState(), (x) => { x.units['P1:0'].currentTileId = 23; });
  const r = startMove(s, 'P1:0', 6);
  assert.equal(r.value, 'GOAL');
  assert.equal(r.state.units['P1:0'].currentTileId, 25);
  assert.equal(r.events.filter((e) => e.type === 'UNIT_STEP').length, 2);
  assert.ok(types(r.events).includes('GOAL_REACHED'));
});

test('후퇴: moveHistory 역추적, 기록 없으면 역방향 연결 사용', () => {
  let s = mutate(makeState(), (x) => { x.units['P1:0'].currentTileId = 4; });
  let r = startMove(s, 'P1:0', 3);
  r = chooseBranch(r.state, 10); // 4→5→10→11
  r = pushBack(r.state, 'P1:0', 2);
  assert.equal(r.state.units['P1:0'].currentTileId, 5); // 경로 역추적 (해안길로 왔으므로 10 → 5)
  const fresh = mutate(makeState(), (x) => { x.units['P1:0'].currentTileId = 17; });
  const r2 = pushBack(fresh, 'P1:0', 2);
  assert.equal(r2.state.units['P1:0'].currentTileId, 15); // prev[17]=16, prev[16]=15
});

test('landingTiles: 분기 양쪽 착지 후보', () => {
  const m = buildMap(map01());
  assert.deepEqual([...landingTiles(m, 4, 2)].sort((a, b) => a - b), [6, 10]);
});

// ───────── 기본 맵 map_01 (거인의 등뼈 산맥, 30칸 이상) ─────────
import { readFileSync } from 'node:fs';
const bigMap = () => JSON.parse(readFileSync(new URL('../data/maps/map_01.json', import.meta.url), 'utf8'));

test('map_01: 30칸 이상 · 최단 경로 30 이상 · 갈림길 3 · 순환 1 · 오류 없음', () => {
  const d = bigMap();
  const { errors } = analyzeMap(d);
  assert.deepEqual(errors, []);
  const m = buildMap(d);
  assert.ok(d.tiles.length >= 30, `tiles=${d.tiles.length}`);
  assert.ok(m.distanceToGoal[m.startTileId] >= 30, `shortest=${m.distanceToGoal[m.startTileId]}`);
  assert.equal(d.tiles.filter((t) => t.type === 'BRANCH').length, 3);
  assert.equal(stronglyConnected(m).length, 1);
  const path = shortestPathToGoal(m, m.startTileId);
  assert.equal(path.at(-1), m.goalTileId);
  // 모든 칸에서 결승점 도달 가능
  for (const t of d.tiles) assert.notEqual(m.distanceToGoal[t.id], undefined, `tile ${t.id} unreachable`);
});

test('통과 피해(passDamage): 지나가면 피해, 착지 시엔 타일 효과만, 통과로는 쓰러지지 않음', () => {
  const pass = lineMapWith({ 2: { type: 'DAMAGE', value: 3, passDamage: 2 } });
  let s = mutate(makeState({ map: pass }), (x) => { x.phase = 'MOVING'; });
  // 지나가기: 0 → 4 (2번 칸 통과)
  const a = startMove(s, 'P1:0', 4);
  assert.equal(a.state.units['P1:0'].hp, a.state.units['P1:0'].baseStats.maxHp - 2);
  assert.ok(a.events.some((e) => e.type === 'UNIT_DAMAGED' && e.source === 'PASS_HAZARD'));
  // 착지: 0 → 2 는 통과 피해 없음 (착지 효과는 TILE_EVENT 단계에서 별도 처리)
  const b = startMove(s, 'P1:0', 2);
  assert.ok(!b.events.some((e) => e.source === 'PASS_HAZARD'));
  // HP 1 이면 통과 피해 무시
  s = mutate(s, (x) => { x.units['P1:0'].hp = 1; });
  assert.equal(startMove(s, 'P1:0', 4).state.units['P1:0'].hp, 1);
});

function lineMapWith(extra) {
  return {
    mapId: 'line', name: 'line', startTileId: 0, goalTileId: 7, traps: {},
    tiles: Array.from({ length: 8 }, (_, i) => ({
      id: i, x: i, y: 0, type: i === 0 ? 'START' : i === 7 ? 'GOAL' : 'NORMAL', next: i === 7 ? [] : [i + 1], ...(extra[i] ?? {}),
    })),
  };
}

test('passDamage 검증: 음수/소수면 무결성 오류', () => {
  const bad = lineMapWith({ 3: { passDamage: -1 } });
  assert.ok(analyzeMap(bad).errors.some((e) => e.includes('passDamage')));
});
