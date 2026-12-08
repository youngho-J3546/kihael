// 픽셀아트 조합 · 에셋 매니페스트 (DOM 없이 검증 가능한 부분)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { composeRows, paletteFor } from '../src/ui/PixelArt.js';
import { AssetStore } from '../src/ui/AssetStore.js';

const read = (p) => JSON.parse(readFileSync(new URL(`../data/${p}`, import.meta.url), 'utf8'));

test('모든 캐릭터·몬스터 look → 16×16, 팔레트에 없는 문자 없음, idle/walk 프레임 차이', () => {
  const defs = [...read('characters.json').characters, ...read('monsters.json').monsters];
  for (const d of defs) {
    assert.ok(d.look, `${d.id}: look 없음`);
    const pal = paletteFor(d.look, d.element);
    for (const frame of ['idle', 'walk']) {
      const rows = composeRows(d.look, frame);
      assert.equal(rows.length, 16, d.id);
      for (const r of rows) {
        assert.equal(r.length, 16, `${d.id} ${frame}: "${r}"`);
        for (const ch of r) assert.ok(ch === '.' || pal[ch], `${d.id}: 팔레트에 없는 문자 "${ch}"`);
      }
    }
    if (!d.look.body) assert.notDeepEqual(composeRows(d.look, 'idle'), composeRows(d.look, 'walk'), `${d.id}: 걷기 프레임 동일`);
  }
});

test('캐릭터 외형이 서로 겹치지 않는다', () => {
  const chars = read('characters.json').characters;
  const keys = chars.map((c) => composeRows(c.look).join('') + JSON.stringify(paletteFor(c.look, c.element)));
  assert.equal(new Set(keys).size, chars.length);
});

test('AssetStore: 미등록/미로드는 null(픽셀아트 폴백), 프레임 사각형 계산', () => {
  const store = new AssetStore({ units: { a: { src: 'a.png', frameWidth: 32, frameHeight: 32, frames: { idle: [0, 1], walk: [2, 3] }, fps: 4 } } });
  assert.equal(store.tileImage('NORMAL'), null);
  assert.equal(store.unitFrame('a', 'idle', 0), null); // 아직 로드 전
  store.images.set('a.png', { width: 128, height: 32 });
  assert.deepEqual(store.unitFrame('a', 'idle', 0).rect, [0, 0, 32, 32]);
  assert.deepEqual(store.unitFrame('a', 'idle', 250).rect, [32, 0, 32, 32]);
  assert.deepEqual(store.unitFrame('a', 'walk', 0).rect, [64, 0, 32, 32]);
  assert.deepEqual(store.unitFrame('a', 'hit', 0).rect, [0, 0, 32, 32]); // 없는 프레임 → idle
  assert.equal(store.unitFrame('b', 'idle', 0), null);
});

test('assets.json 매니페스트는 유효한 JSON 이고 기본은 비어 있다', () => {
  const m = read('assets.json');
  assert.deepEqual(Object.keys(m.tiles), []);
  assert.deepEqual(Object.keys(m.units), []);
});
