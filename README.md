# 주사위 행로 (Dice Road)

2~4인 턴제 전략 보드 RPG. 주사위 보드 RPG 장르를 오마주하되 캐릭터·맵·카드·명칭은 모두 오리지널이다.
승리 조건: **레이스**(결승점 도달/통과) · **섬멸**(상대 파티 전멸) · **턴 제한 판정**(30턴: 잔여 거리 → 생존 수 → HP 비율).

```bash
npm start            # http://localhost:5173  (의존성 없음, Node 18+)
npm test             # 단위 테스트 80개 (node:test)
npm run sim          # 헤드리스 봇 대전 1000판
npm run validate     # 데이터 스키마 검증
```

## 1. 파일 구조와 책임 [1/10]

| 경로 | 책임 |
|---|---|
| `src/core/SeededRNG.js` | mulberry32 결정론 RNG. 상태(uint32)는 `GameState.rngState` 에 저장 → 시드 리플레이 |
| `src/core/GameState.js` | 상태 생성, 셀렉터, 트랜잭션(`beginTx/emit/commitTx`), 페이즈 전이 그래프, 승리 판정 |
| `src/core/TurnManager.js` | 턴 상태 머신 `dispatch(state, action) → {state, events, ok}` |
| `src/core/MapGraph.js` | 맵 무결성 분석, 역방향 BFS 거리장, 경로/도달/순환(SCC) 헬퍼 |
| `src/core/MoveEngine.js` | 1칸씩 이동, 분기·지나치기 조우, 순환 가드, GOAL 즉시 판정, 후퇴/전진/워프 |
| `src/core/DiceSystem.js` | 가중치 CDF 샘플링, 수정자 파이프라인 (set→multiply→add→clamp) |
| `src/core/CombatEngine.js` | 주사위 대결, 속성 상성, 크리티컬, 방어 붕괴, 이탈/보상, 반격 |
| `src/core/CharacterSystem.js` | 유닛 모델, 스탯 계산기, 패시브 훅 디스패처, 파티 편성 검증, 리더 승계 |
| `src/core/EffectResolver.js` | 카드 검증·사용, `{op, params}` 효과 DSL 실행기, 버프 수명, 덱/드로우, 타일 이벤트 |
| `src/core/DataValidator.js` / `DataLoader.js` | 통합 스키마 검증 / Node·브라우저 공용 로더 |
| `src/ai/BotController.js` | CPU 의사결정 (성향 4종) |
| `src/ui/*` | `AnimationQueue`, `SoundBus`, `BoardRenderer`(쿼터뷰), `PixelArt`(도트 스프라이트), `AssetStore`(이미지 에셋 폴백), `DiceAnimator`, `CombatModal`, `ViewModel`, `GameApp` |
| `data/*.json`, `data/maps/*.json` | 규칙·캐릭터(+패시브)·카드·몬스터·맵. 모든 수치는 여기에만 존재 |
| `scripts/` | `simulate.js`(봇 대전), `validate-data.js`, `serve.js`(정적 서버) |

**코어 규약**: `src/core/` 는 DOM 을 참조하지 않는다. 입력 state 는 절대 변경되지 않고(깊은 복사본에서 작업), 결과로 새 state 와 이벤트 배열을 돌려준다. UI 는 이벤트만 소비한다.

## 2. 턴 상태 전이표 [2/10]

| 현재 상태 | 허용 액션 | 다음 상태 |
|---|---|---|
| `MATCH_INIT` | `START_MATCH` | `TURN_START` |
| `TURN_START` | (자동) 드로우·에너지·DOT·`ON_TURN_START` | `PRE_MOVE_ACTION` / 전원 기절 → `TURN_END` / DOT 전멸 → `MATCH_END` |
| `PRE_MOVE_ACTION` | `SELECT_UNIT`, `USE_CARD` | `PRE_MOVE_ACTION` (카드로 전멸 시 `MATCH_END`) |
| `PRE_MOVE_ACTION` | `ROLL_DICE` / `PASS` | `DICE_ROLL` / 빙결·속박 → `TURN_END` |
| `DICE_ROLL` | (자동) | `MOVING` / 이동력 0 → `TURN_END` |
| `MOVING` | (자동), 대기 중 `CHOOSE_BRANCH` · `RESOLVE_ENCOUNTER` | `TILE_EVENT` / GOAL → `MATCH_END` |
| `TILE_EVENT` | (자동) | 몬스터·같은 칸 적·습격 → `COMBAT` / `TURN_END` |
| `COMBAT` | (자동), 카드 창 `USE_CARD` · `PASS` | `TURN_END` / 전멸 → `MATCH_END` |
| `TURN_END` | (자동) 버프 틱·`ON_TURN_END`·다음 플레이어 | `TURN_START` / 턴 초과 → `MATCH_END` |

예외 규칙: 허용되지 않는 액션은 상태를 바꾸지 않고 `INVALID_TRANSITION`, 잘못된 payload·차례 아닌 플레이어는 `INVALID_ACTION`. 사망 유닛은 이동·조우·카드 대상에서 제외. 대상이 사라지면 자동 대체(`TARGET_FALLBACK`)하거나 효과를 건너뛴다. 분기 선택이 비면 `next[0]`. 엔진 내부의 잘못된 전이는 `PHASE_GRAPH` 가 즉시 throw 한다.

## 3. 맵 · 이동 [3/10, 4/10]

- 타일: `{id, x, y, type, next[], value?, enemy_id?, trap_id?, label?, branchLabels?}`. 타입 11종 (`START, NORMAL, BRANCH, HEAL, DAMAGE, TRAP, CARD_DRAW, MONSTER, WARP, PUSH, GOAL`).
- 타일 선택 필드 `passDamage`: 착지하지 않고 **지나가기만 해도** 입는 피해(통과로는 HP 1 미만으로 떨어지지 않음). 착지 시에는 원래 타일 효과만 적용.
- `map_01` **거인의 등뼈 산맥** (기본, 53칸, 최단 37칸): 3줄 지그재그. 갈림길 3곳 — 숲 갈림길(큰길·회복 / 숲길·카드+함정+고블린, 같은 길이), 수련장 입구(본길 / 순환로 `21→32→33→34→20→21`), 절벽 갈림길(우회로 / 절벽 지름길 −6칸, 통과 피해 2·착지 피해 3·골렘). 워프 `42→47`, 후퇴 `30·48`, 몬스터 8곳.
- `map_short` **안개 계곡** (연습용, 26칸, 최단 17칸): 예전 기본 맵. 엔진 단위 테스트의 고정 픽스처로도 쓴다. 목록은 `data/maps/index.json`.
- 순환 안전: 같은 턴 재방문 시 `LOOP_DETECTED`, `rules.move.maxStepsPerTurn` 도달 시 `MOVE_GUARD_HALT`.
- 후퇴는 `moveHistory` 를 거슬러 가고, 기록이 없으면 역방향 연결(`prev[0]`)을 쓴다.
- 주사위 파이프라인: **BEFORE_ROLL**(가중치·고정 눈금·주사위 수·재굴림·이동 불가) → CDF 샘플링 → **ON_ROLL**(짝/홀 조건 포함 값 보정) → 기본 클램프(최소 0). 같은 단계 안 적용 순서는 `set → multiply → add/sub → clamp`. 가중치 합이 0 이하면 균등 분포로 폴백.

## 4. 전투 공식 [5/10]

```
공격 파워 = 기본 ATK + 공격 주사위 + (버프로 인한 ATK 증감)
방어 파워 = 기본 DEF + 방어 주사위 + (버프로 인한 DEF 증감)
피해 = max(0, round((공격 파워 - 방어 파워) × 속성배율 × 크리배율 × 피격배율))
      (공격 파워 > 방어 파워면 최소 minDamageOnBreak=1 보장 → DEFENSE_BROKEN)
```
- 속성: 화→풍→지→수→화 (유리 1.25 / 불리 0.8 / 동일·무 1.0), `rules.elements` 에서 정의.
- 크리티컬: 공격 주사위가 `critOnFaces`(6) 이거나 `critRate` 확률 → `critDmg` 배율.
- 단계: `COMBAT_START → PRE_COMBAT_CARD(공격측→방어측) → DICE_ROLL_PHASE → DAMAGE_CALC → POST_COMBAT → [COUNTER_ATTACK] → COMBAT_END`.
- 방어 붕괴 시 카드 트리거(`ADD_COMBAT_TRIGGER`)·`rules.combat.onDefenseBroken` 실행. HP 0 → `UNIT_DEFEATED`·`UNIT_RETIRED`·승리 보상(카드/회복). 반격은 몬스터(기본) 또는 `counter` 상태를 가진 유닛만.

## 5. 캐릭터 · 패시브 · 파티 [6/10]

- 스탯 `{maxHp, atk, def, spd, critRate, critDmg}` + `element`, `cost`, `passiveId`. 최종 스탯 = `(기본 + Σflat) × (1 + Σpct)`, HP 는 `[0, maxHp]`.
- 훅 12종: `ON_MATCH_START, ON_TURN_START, ON_TURN_END, ON_BEFORE_DICE_ROLL, ON_AFTER_MOVE, ON_COMBAT_START, ON_ATTACK_ROLL, ON_DEFEND_ROLL, ON_DEAL_DAMAGE, ON_TAKE_DAMAGE, ON_KILL, ON_DEFEAT`. 발동 순서: 활성 플레이어부터 턴 순서 → 파티 안에서는 리더 먼저, 그다음 슬롯 순. 조건(`hpBelowPct`, `defenseBroken`, `stepsAtLeast` 등), `oncePerTurn`, `leaderOnly`(오라) 지원.
- 파티: 1~4명(기본 3), 중복 금지(옵션), 코스트 상한 `maxPartyCost`. 리더가 쓰러지면 다음 생존자가 리더가 된다. GOAL 판정 기준은 `goalRule: ANY_MEMBER | LEADER_ONLY`. 생존자가 0이 되면 `PARTY_WIPED`.

## 6. 카드 DSL [7/10]

`{ id, name, category, cost, timing, targetType, description, effects: [{ op, params }] }`

| op | params |
|---|---|
| `MODIFY_DICE_VALUE` | `dice: MOVE/ATTACK/DEFENSE`, `delta`, `setValue`, `multiply`, `min`, `max`, `condition: even/odd` |
| `SET_DICE_WEIGHTS` | `dice`, `weights: {face: w}`, `mode: set/multiply/add` |
| `TELEPORT_TO_TILE` / `PUSH_STEPS` | `tileId`/`range`/`allowGoal` · `steps`(±) |
| `MODIFY_HP` / `APPLY_BUFF` / `APPLY_DEBUFF` | `delta` · `id`, `duration`, `amount`, `stats`, `flags`, `expires: COMBAT` |
| `DRAW_CARDS` / `DISCARD_RANDOM_ENEMY_CARD` | `count` · `count`, `from: HAND/DECK` |
| `ADD_COMBAT_TRIGGER`, `CLEANSE` | (확장) |

사용 창: 이동 전(`MAIN_PHASE, BEFORE_ROLL, ON_ROLL, BEFORE_STEP, ON_ARRIVE`), 전투 공격측(`PRE_COMBAT, ON_ATTACK`), 전투 방어측(`PRE_COMBAT, ON_DEFEND`). 핸드 5장, 덱이 비면 버린 더미를 셔플해 복구. 미지원 op·잘못된 params 는 `EFFECT_WARNING` 을 남기고 그 항목만 건너뛴다. 새 op 는 `registerEffectOp(name, handler)` 로 추가한다.

## 7. 봇 성향 [8/10]

| 가중치 | BALANCED | RUSHER | AGGRESSIVE | CAUTIOUS |
|---|---|---|---|---|
| distance (1칸 단축) | 3 | **5** | 2.5 | 2.5 |
| heal / hazard | 1.2 / 1.5 | 0.8 / 1.0 | 0.8 / 1.0 | **2.2 / 3.0** |
| combat / risk | 1.2 / 1.2 | 0.6 / 0.9 | **2.2 / 0.7** | 0.8 / **2.5** |
| kill / death | 8 / 14 | 4 / 10 | **14** / 10 | 6 / **30** |
| 카드 배율 | 균등 | MOVE 1.8 | COMBAT 1.7, DEBUFF 1.5 | BUFF 1.6 |
| useThreshold | 2.5 | 2.0 | 2.0 | 3.0 |

- 갈림길: 남은 이동력만큼 모든 경로를 내다보고 최고 착지 점수(거리 단축 + 타일 효과 + 전투 기대값)를 비교한다. 동점·미세 차이는 상태 해시로 시드한 RNG 로 변주를 준다(같은 상태면 같은 결정).
- 카드: (카드 × 대상 후보)별 점수를 계산해 임계값을 넘는 최고 점수 카드를 쓰고, 없으면 굴림/PASS. HP 가 낮을수록 회복 가치가 커지고, 결승점이 사정권이면 이동 카드 가치가 커진다. 이미 디버프된 적에게 추가 효과를 주는 연계에는 가점, 같은 디버프 중복 부여에는 0점.
- 전투 기대값은 `estimateCombat` 가 6×6 주사위 조합을 열거해 계산한다(크리·속성·반격 반영).

## 8. UI [9/10]

```
┌ HUD: 턴/최대 · 활성 플레이어·페이즈 · 플레이어별 초상화/HP/🏁잔여 거리/⚡/🂠 · 1x/2x · 사운드 · 새 경기 ┐
│ 보드 캔버스 (쿼터뷰 픽셀아트 블록·소품, 분기 화살표, 워프 호, 말/HP/상태, │ 이벤트 로그   │
│ 분기 후보 하이라이트, 주사위 오버레이, 전투 모달, 배너, 툴팁)           │ (스크롤)     │
└ 도크: 핸드(코스트·타이밍·대상·설명·사용불가 사유) · 상황별 버튼(굴림/분기/습격/전투 패스/대상 선택) ┘
```
- `AnimationQueue`: 코어 이벤트를 `durationMs / speed` 간격으로 하나씩 재생한다. 재생 중에는 입력을 잠그고(`locked`), 큐가 비면 잠금을 풀고 `onIdle` → 다음 사람 입력 또는 봇 차례로 넘어간다. 0ms 이벤트는 한 틱에 묶어 처리한다. `Enter`·스킵 버튼은 `skipAll`.
- **그래픽: 쿼터뷰 픽셀아트.** `BoardRenderer` 는 맵 격자를 2:1 아이소메트릭으로 투영해 풀밭 섬 위에 돌길 블록(타일 종류별 텍스처·소품: 상자/하트/가시/표지판/깃발/포탈)을 올리고, 화면 Y 순으로 몬스터·말을 그린다. 정적 레이어는 리사이즈 때만 다시 그린다.
- `PixelArt.js`: 16×16 도트 스프라이트를 문자열 도트맵 + 팔레트로 조합한다. 캐릭터·몬스터 외형은 `characters.json`·`monsters.json` 의 `look`(`head`·`item`·`body`·색상) 으로 정의하며, 걷기(깡충)·대기(호흡)·피격(흰 깜빡임) 프레임이 있다. HUD·설정·전투 창 초상도 같은 스프라이트를 쓴다.
- `AssetStore` + `data/assets.json`: 생성/제작한 PNG 를 등록하면 해당 타일·유닛만 이미지로 교체, 미등록·로드 실패는 픽셀아트로 폴백. 규격과 이미지/사운드 생성 프롬프트는 [docs/ASSETS.md](docs/ASSETS.md).
- `ViewModel`: 렌더러는 최종 상태가 아니라 지금까지 재생된 시점의 위치·HP 를 그린다(칸 단위 이동 트윈).
- 사운드 키 10종(`SFX_DICE_ROLL … SFX_VICTORY`)을 `SoundBus` 로 발행한다. 오디오 파일 없이 Web Audio 신스로 재생.
- 조작: Space 굴림, 숫자키 분기, Enter 기본 경로/연출 스킵, Esc 대상 선택 취소, 보드 클릭으로 분기·대상·유닛 선택.

## 9. 시뮬레이션 결과 (현재 데이터 기준)

`node scripts/simulate.js 1000 2` / `node scripts/simulate.js 400 4` — 파티 4종 × 성향 4종을 판마다 좌석에 돌려 배정해 좌석·구성·성향 효과를 분리 측정한다. 교착 0 · 예외 0.

| 지표 (2인) | 맵 확장 전 (17칸) | 맵 확장 + 밸런스 후 (37칸) |
|---|---|---|
| 평균 라운드 (p10 / 중앙 / p90) | 4.7 (– / 4 / 7) | **10.2** (7 / 10 / 14) |
| 판당 전투 | 2.1 | 3.9 |
| 선공 승률 (공정 50%) | 57.7% | **49.8~50.3%** (3000판) |
| 성향 승률 BALANCED / RUSHER / AGGRESSIVE / CAUTIOUS | 53 / 42 / 56 / 48% | **51 / 53 / 47 / 49%** (3000판) |
| 파티 승률 (4종) | 55 / 50 / 49 / 46% | **51 / 47 / 53 / 50%** (3000판) |
| 승리 유형 | 레이스 100% | 레이스 99.6%, 섬멸 0.4% |

4인전(400판): 평균 10.0라운드, 선공 승률 25.3%(공정 25%), 성향 승률 23.5~26.8%.

**조정 내용** (모두 데이터 또는 봇 가중치, 엔진은 범용 기능만 추가)
- 맵: 최단 17 → 37칸, 지름길 절약폭 8 → 6칸 + 통과 피해(`passDamage`) 도입.
- 규칙: `combat.unitCounter: true` — 지나치기 조우가 공격 측만 이득이던 구조(AGGRESSIVE 과강)를 해소. 단, 기절(`blocksAction`)한 방어자는 반격 불가.
- 규칙: `turnOrderCompensation` — 후공 좌석 k 에게 출발 +k칸(최대 3), 에너지 +k(최대 2). 레이스 게임이라 에너지·카드 보너스만으로는 선공 이점(55%)이 줄지 않았고, 출발 칸 보정으로 50% 로 맞췄다.
- 카드: `반격 태세` 를 반격 부여 → 방어 +1 · 이번 전투 공격 +2 로 변경(전역 반격 규칙과 중복 해소).
- 캐릭터: 장거리 맵에서 저체력 파티가 크게 밀려(38%) HP 상향 — 잿불 현자 8→10, 안개 주자 7→9, 불꽃 사수 8→10·DEF 1→2. 너울 창기사 11→10, 묘지 수도승 10→9.
- 봇: RUSHER(빈사 유닛 선두 배치 금지, 전투 카드 사용 증가, 위험 가중↑), CAUTIOUS(과도한 회피 완화).

**남은 과제**: 섬멸 승리는 0.4% 로 드물다(턴마다 유닛 1명만 움직여 교전 빈도가 낮음). 평균 길이를 12라운드 이상으로 늘리거나 섬멸 비중을 키우려면 맵 추가·몬스터 밀도 조정이 필요하다 → [ROADMAP.md](ROADMAP.md) Phase 4.
