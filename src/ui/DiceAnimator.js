// 주사위 굴림 연출: 굴러가는 눈금 → 최종 눈금 + 보정 내역 표시. 지속 시간은 AnimationQueue 가 정한 durationMs.
const PIPS = { 1: [4], 2: [0, 8], 3: [0, 4, 8], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8] };

export function dieFaceHTML(value) {
  const on = new Set(PIPS[value] ?? []);
  const cells = Array.from({ length: 9 }, (_, i) => `<span class="pip${on.has(i) ? ' on' : ''}"></span>`).join('');
  return `<div class="die" data-value="${value}">${cells}</div>`;
}

export function describeTrace(trace = []) {
  return trace
    .filter((t) => t.op && t.before !== undefined && t.after !== undefined && !Array.isArray(t.before))
    .map((t) => `${t.op === 'add' ? (t.after - t.before >= 0 ? '+' : '') + (t.after - t.before) : `${t.op}→${t.after}`}${t.source ? ` (${t.source.replace(/^(card|passive|status):/, '')})` : ''}`)
    .join(' ');
}

export class DiceAnimator {
  constructor(root) {
    this.root = root;
    this.timer = null;
  }

  /** @returns {Promise<void>} */
  roll({ dice, value, label = '', trace = [], durationMs = 900, faces = [1, 2, 3, 4, 5, 6] }) {
    clearInterval(this.timer);
    const n = Math.max(1, dice.length);
    this.root.classList.add('show');
    this.root.innerHTML = `<div class="dice-label">${label}</div><div class="dice-row"></div><div class="dice-result"></div>`;
    const row = this.root.querySelector('.dice-row');
    const result = this.root.querySelector('.dice-result');
    const rollTime = durationMs * 0.6;
    const start = performance.now();
    return new Promise((resolve) => {
      this.timer = setInterval(() => {
        if (performance.now() - start >= rollTime) {
          clearInterval(this.timer);
          row.innerHTML = dice.map((d) => dieFaceHTML(d)).join('');
          row.classList.add('landed');
          const extra = describeTrace(trace);
          result.textContent = dice.length ? `${dice.reduce((a, b) => a + b, 0)}${extra ? ` ${extra}` : ''} ⇒ ${value}` : `이동 불가 ⇒ ${value}`;
          this.timer = setTimeout(() => { this.hide(); resolve(); }, Math.max(120, durationMs - rollTime));
          return;
        }
        row.classList.remove('landed');
        row.innerHTML = Array.from({ length: n }, () => dieFaceHTML(faces[Math.floor(Math.random() * faces.length)])).join('');
      }, 70);
    });
  }

  hide() {
    clearInterval(this.timer);
    this.root.classList.remove('show');
  }
}
