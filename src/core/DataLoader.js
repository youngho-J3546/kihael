// 데이터 로더: Node(fs) / 브라우저(fetch) 양쪽 지원. 로드 후 validateGameData 로 검증.
import { validateGameData } from './DataValidator.js';

export const DATA_FILES = ['rules.json', 'characters.json', 'abilities.json', 'monsters.json'];

export async function loadGameData({ baseUrl = './data/', mapId = 'map_01', readJson } = {}) {
  const read = readJson ?? (async (p) => {
    const res = await fetch(baseUrl + p);
    if (!res.ok) throw new Error(`데이터 로드 실패 ${p}: ${res.status}`);
    return res.json();
  });
  const [rules, characters, abilities, monsters, map] = await Promise.all([
    ...DATA_FILES.map((f) => read(f)),
    read(`maps/${mapId}.json`),
  ]);
  const bundle = { rules, characters, abilities, monsters, map };
  return { bundle, report: validateGameData(bundle) };
}
