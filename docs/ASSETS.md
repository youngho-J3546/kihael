# 에셋 제작 가이드

현재 게임은 **코드로 그린 픽셀아트**(`src/ui/PixelArt.js`)만으로 완결된다. 이미지 생성 AI 로 만든 그림은
`data/assets.json` 에 등록하면 해당 항목만 교체되고, 등록하지 않았거나 불러오기에 실패한 항목은 자동으로 픽셀아트로 그린다.

## 1. 원칙 3가지

1. **여백과 무텍스트 고정** — 카드·타일·캐릭터 이미지에는 항상 `no text, no watermark` 를 넣는다. 이미지 안의 글자는 UI 와 충돌하고 축소하면 뭉개진다.
2. **가이드 이미지 참조** — 새 타일·캐릭터를 뽑을 때 마음에 드는 이전 결과물을 레퍼런스로 함께 넣어 톤앤매너를 고정한다. 아래 프롬프트의 `[REF]` 자리에 첨부한다.
3. **핵심 에셋부터 선확보** — 처음엔 아래 "1차 세트"만 만들어 보드가 돌아가는 감각을 확인한 뒤 확장한다.

**1차 세트**: 주사위 1 · 기본 타일 4종(NORMAL, HEAL, DAMAGE/TRAP, GOAL) · 테스트 캐릭터 2명(`iron_warden`, `ember_sage`) · 기본 효과음 5개(`DICE_ROLL`, `STEP_MOVE`, `COMBAT_HIT`, `HEAL`, `CARD_PLAY`).

## 2. 규격 (게임에 바로 꽂히는 형식)

| 종류 | 매니페스트 키 | 규격 |
|---|---|---|
| 타일 | `tiles.<TYPE>` (`NORMAL`, `HEAL`, `GOAL` …) | 쿼터뷰 블록 1장, **투명 배경 PNG**, 가로:세로 ≈ 28:19 (윗면 2:1 마름모 + 옆면 두께). 권장 448×304 |
| 유닛 | `units.<캐릭터·몬스터 id>` | **가로 스트립 스프라이트 시트**, 프레임 정사각형(권장 128×128), 투명 배경. 기본 배치 `idle 0–1 · walk 2–3 · hit 4` |
| 초상 | `portraits.<id>` | 정사각형 PNG (HUD·전투 창) |

```json
{
  "tiles": { "NORMAL": "assets/tiles/normal.png", "HEAL": "assets/tiles/heal.png" },
  "units": { "iron_warden": { "src": "assets/units/iron_warden.png", "frameWidth": 128, "frameHeight": 128,
                               "frames": { "idle": [0, 1], "walk": [2, 3], "hit": [4] }, "fps": 4 } },
  "portraits": { "iron_warden": "assets/portraits/iron_warden.png" }
}
```
생성 결과의 단색 배경(아래 프롬프트는 마젠타 `#ff00ff`)은 투명으로 지운 뒤 넣는다.

## 3. 프롬프트

### 3-A. 현재 화면과 맞는 픽셀아트 버전 (권장)

- **캐릭터 시트**
  `16-bit pixel art fantasy RPG character sprite sheet, chibi proportions (2.5 heads tall), [외형: e.g. stout knight in steel full helm with round shield, earth-brown tabard], 5 frames in one horizontal row: idle A, idle B (1px breathing bob), walk A, walk B, hit (white flash), consistent size and palette across frames, 1px dark outline, limited 24-color palette, facing right 3/4 view, flat solid magenta #ff00ff background, no text, no watermark` + `[REF]`
- **타일 세트**
  `16-bit pixel art isometric board game tile set, 2:1 quarter-view raised stone blocks of identical size, [종류: cobblestone path / glowing emerald heal rune on grass / red cracked lava hazard / spiked trap / blue crystal card shrine / golden goal tile with small flag], crisp 1px outline, consistent top-left lighting, flat solid magenta #ff00ff background, evenly spaced grid, no text, no watermark` + `[REF]`
- **주사위**
  `16-bit pixel art six-sided ivory die, 6 frames horizontal strip tumbling in mid-air with small golden sparkles, 1px outline, flat solid magenta #ff00ff background, no text`

### 3-B. 일러스트(애니메 셀 셰이딩) 버전 — 그림체 전체를 바꿀 때

받은 원문 프롬프트. 픽셀아트와 섞으면 톤이 깨지므로 **보드 전체를 이 그림체로 바꿀 때만** 쓴다.

- 캐릭터 기준 시트: `2D anime fantasy character concept sheet, young swordsman with messy dark hair and scarf, expressive eyes, clean cel shading with soft rim light, neutral warm background, front 3/4 view standing pose and small chibified board token icon side by side, consistent proportions, no text, high clarity`
  → 한 캐릭터의 기준 시트를 먼저 뽑고, 다음 캐릭터는 외형 묘사만 바꿔 같은 구도·채색을 유지.
- 타일 세트: `2D top-down isometric board game tile set on clean solid background, stone path tile, glowing emerald heal rune tile, spiked hazard tile, crystal card draw tile, golden goal portal tile, crisp outlines, cohesive fantasy RPG art style, uniform size, no text`
- 카드 일러스트: `2D fantasy trading card illustration, swirling wind blades cutting through air with motion streaks, dynamic diagonal composition, vibrant cyan and silver tones, painterly anime style, clean edges, no borders, no text`
- 모션 시트: `2D game character sprite animation sheet, 4 frames horizontal strip from left to right, subtle breathing idle loop to sword slash motion, consistent character design and size across all frames, clean solid background, smooth motion, no text`
- 주사위 VFX: `2D stylized six-sided die tumbling and bouncing in mid-air with motion blur and golden spark trail, clean game VFX style, dark background for easy blending, loopable motion`
  → 영상 클립은 8~12fps 로 줄여 스프라이트 시트로 자르고, 위치/스케일 트윈(흔들림·점프·플래시)과 조합.

### 3-C. 사운드 · BGM

현재 효과음 10종은 WebAudio 합성(`src/ui/SoundBus.js`)이다. 녹음/생성한 파일로 바꿀 때 키와 프롬프트:

| SFX 키 | 프롬프트 |
|---|---|
| `DICE_ROLL` | `clattering wooden and ivory dice rolling and landing on a tabletop, crisp tactile foley, clean sound effect, no music` |
| `STEP_MOVE` | `light leather boot step on stone tile, subtle crisp game UI sound effect, short duration, clean` |
| `COMBAT_HIT` / `CRIT_HIT` | `sharp sword impact with metallic chime and heavy hit punch, arcade RPG attack sound effect, punchy, clean` |
| `HEAL` / `CARD_PLAY` | `bright sparkling magic chime ascending softly, fantasy heal and card draw sound effect, clean` |
| BGM | `upbeat yet tense fantasy tactical board game background music, marimba, pizzicato strings, light percussion, adventurous mood, clean seamless loop, no vocals` |

## 4. 현재 환경에서의 생성 상태

이 저장소 작업 세션에서 이미지 생성 API 호출을 시도했으나 실행되지 않았다
(Gemini 직접 호출: API 키가 해당 서비스에 막힘 / OpenRouter: 이미지 출력에 필요한 최소 잔액 $1 미만).
잔액을 충전하거나 다른 생성 도구로 만든 PNG 를 `assets/` 에 넣고 매니페스트에 등록하면 된다.
