// 사용: node scripts/validate-data.js   (모든 data/maps/*.json 포함 검증)
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateGameData, formatReport } from '../src/core/DataValidator.js';

const dir = fileURLToPath(new URL('../data/', import.meta.url));
const read = (p) => JSON.parse(readFileSync(dir + p, 'utf8'));
const maps = readdirSync(dir + 'maps').filter((f) => f.endsWith('.json') && f !== 'index.json').map((f) => read(`maps/${f}`));
const res = validateGameData({
  rules: read('rules.json'), characters: read('characters.json'), abilities: read('abilities.json'), monsters: read('monsters.json'), maps,
});
console.log(formatReport(res));
process.exit(res.ok ? 0 : 1);
