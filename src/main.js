import { loadGameData } from './core/DataLoader.js';
import { formatReport } from './core/DataValidator.js';
import { GameApp } from './ui/GameApp.js';
import { AssetStore } from './ui/AssetStore.js';

const { bundle, report } = await loadGameData({ baseUrl: './data/' });
if (!report.ok) {
  document.body.innerHTML = `<pre style="color:#f87171;padding:24px">${formatReport(report)}</pre>`;
  throw new Error('데이터 검증 실패');
}
if (report.warnings.length) console.info(formatReport(report));
// 이미지 에셋은 선택 사항: 매니페스트가 없거나 비어 있으면 코드 픽셀아트만 쓴다
const manifest = await fetch('./data/assets.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
const assets = await new AssetStore(manifest).load();
window.app = new GameApp(document.getElementById('app'), bundle, { assets });
