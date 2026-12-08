// [10/10] 통합 스키마 검증기
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateGameData } from '../src/core/DataValidator.js';
import { loadBundle } from './helpers.js';

test('기본 데이터 4종 + rules 검증 통과', () => {
  const r = validateGameData(loadBundle());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test('필수 필드/타입/범위 오류 검출', () => {
  const b = loadBundle();
  delete b.characters.characters[0].stats.spd;
  b.characters.characters[1].stats.critRate = 2;
  b.characters.characters[2].element = 'LIGHT';
  b.characters.characters[3].passiveId = 'nope';
  b.abilities.abilities[0].timing = 'WHENEVER';
  b.abilities.abilities[1].effects = [{ params: {} }];
  b.abilities.abilities[2].targetType = 'SELF';
  b.abilities.abilities[2].effects = [{ op: 'DISCARD_RANDOM_ENEMY_CARD', params: { count: 1 } }];
  delete b.monsters.monsters[0].rewardCardCount;
  delete b.monsters.monsters[0].rewardHeal;
  b.map.tiles[3].next = [404];
  b.map.startTileId = 777;
  const r = validateGameData(b);
  const msg = r.errors.map((e) => `${e.file}:${e.path}:${e.message}`).join('\n');
  for (const needle of ['stats.spd', 'critRate', 'LIGHT', 'nope', 'timing', '.op', 'ENEMY 대상', 'rewardCardCount', '404', 'startTileId 777']) {
    assert.ok(msg.includes(needle), `missing: ${needle}\n${msg}`);
  }
  assert.equal(r.ok, false);
});

test('미지원 op 는 경고(런타임 폴백), 고립 타일 경고', () => {
  const b = loadBundle();
  b.abilities.abilities[0].effects.push({ op: 'FUTURE_OP', params: {} });
  b.map.tiles.push({ id: 99, x: 0, y: 0, type: 'NORMAL', next: [25] });
  const r = validateGameData(b);
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.message.includes('FUTURE_OP')));
  assert.ok(r.warnings.some((w) => w.message.includes('고립')));
});
