// 이미지 에셋 레지스트리. data/assets.json 매니페스트에 등록된 PNG 만 불러오고,
// 등록되지 않았거나 불러오기에 실패한 항목은 null → 렌더러가 코드 픽셀아트로 그린다.
//
// 매니페스트 형식 (경로는 index.html 기준):
// {
//   "tiles": { "NORMAL": "assets/tiles/normal.png", ... },             // 타일 블록 1장 (윗면+옆면, 투명 배경)
//   "units": { "iron_warden": { "src": "assets/units/iron_warden.png",  // 가로 스트립 스프라이트 시트
//              "frameWidth": 64, "frameHeight": 64,
//              "frames": { "idle": [0, 1], "walk": [2, 3], "hit": [4] }, "fps": 4 } },
//   "portraits": { "iron_warden": "assets/portraits/iron_warden.png" }
// }
export class AssetStore {
  constructor(manifest = {}, { baseUrl = './' } = {}) {
    this.manifest = { tiles: {}, units: {}, portraits: {}, ...manifest };
    this.baseUrl = baseUrl;
    this.images = new Map(); // src -> HTMLImageElement (로드 완료분만)
    this.failed = new Set();
  }

  /** 등록된 모든 이미지 로드. 실패는 경고만 하고 계속 (폴백 사용). */
  async load() {
    if (typeof Image === 'undefined') return this;
    const srcs = new Set([
      ...Object.values(this.manifest.tiles ?? {}),
      ...Object.values(this.manifest.units ?? {}).map((u) => u?.src),
      ...Object.values(this.manifest.portraits ?? {}),
    ].filter(Boolean));
    await Promise.all([...srcs].map((src) => new Promise((resolve) => {
      const img = new Image();
      img.onload = () => { this.images.set(src, img); resolve(); };
      img.onerror = () => { this.failed.add(src); console.warn(`[assets] 불러오기 실패 → 픽셀아트로 대체: ${src}`); resolve(); };
      img.src = this.baseUrl + src;
    })));
    return this;
  }

  tileImage(type) {
    const src = this.manifest.tiles?.[type];
    return src ? this.images.get(src) ?? null : null;
  }

  /** 유닛 프레임: {image, rect:[sx,sy,sw,sh]} 또는 null */
  unitFrame(id, frame, now = 0) {
    const u = this.manifest.units?.[id];
    const img = u && this.images.get(u.src);
    if (!img) return null;
    const list = u.frames?.[frame] ?? u.frames?.idle ?? [0];
    const i = list[Math.floor((now / 1000) * (u.fps ?? 4)) % list.length];
    const fw = u.frameWidth ?? img.height;
    const fh = u.frameHeight ?? img.height;
    const cols = Math.max(1, Math.floor(img.width / fw));
    return { image: img, rect: [(i % cols) * fw, Math.floor(i / cols) * fh, fw, fh] };
  }

  portrait(id) {
    const src = this.manifest.portraits?.[id];
    return src && this.images.has(src) ? this.baseUrl + src : null;
  }
}
