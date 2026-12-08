import { loadGameData } from './core/DataLoader.js';
import { formatReport } from './core/DataValidator.js';
import { GameApp } from './ui/GameApp.js';

const { bundle, report } = await loadGameData({ baseUrl: './data/' });
if (!report.ok) {
  document.body.innerHTML = `<pre style="color:#f87171;padding:24px">${formatReport(report)}</pre>`;
  throw new Error('데이터 검증 실패');
}
if (report.warnings.length) console.info(formatReport(report));
window.app = new GameApp(document.getElementById('app'), bundle);
