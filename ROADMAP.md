# 단계별 구현 로드맵 [10/10]

각 단계의 완료 기준(DoD)과 AI 코딩 툴에 그대로 붙여 넣을 수 있는 실행 프롬프트. 현재 저장소는 Phase 1~3 완료, Phase 4 일부(기본 맵 35칸 확장 + 밸런스 1차, 2x 속도, 시드 리플레이 기반) 상태다.

---

## Phase 1 — 코어 엔진 & 데이터 로더 MVP ✅

**DoD**
- [x] `DataValidator` 가 rules/characters/abilities/monsters/maps 의 필수 필드·타입·범위·참조 무결성을 검사한다 (오류 = 로드 거부, 경고 = 로그).
- [x] `SeededRNG` 로 같은 시드 + 같은 액션 → 같은 결과.
- [x] `GameState`·`TurnManager`·`MoveEngine`·`CombatEngine`·`EffectResolver`·`CharacterSystem` 이 DOM 없이 `(state, action) → (state', events)` 로 동작한다.
- [x] 예외 규칙(빙결/기절 스킵, 사망자 제외, GOAL 즉시 승리, 분기/대상 폴백, `INVALID_TRANSITION`) 단위 테스트를 통과한다.

**프롬프트**
```
src/core/ 에 DOM 비의존 순수 엔진을 구현하라. 규칙:
1) 모든 수치·타일·스킬은 data/*.json 에서만 읽는다. DataValidator.validateGameData(bundle) 가 {ok, errors[], warnings[]} 를 반환하고,
   createGameState 는 errors 가 있으면 throw 한다.
2) 상태 변경은 beginTx(state) → ctx.s 변경 + emit(ctx, type, payload) → commitTx(ctx) 로만 한다. 입력 state 는 절대 변경하지 않는다.
3) TurnManager.dispatch(state, action) 는 허용되지 않은 액션이면 같은 state 참조와 INVALID_TRANSITION 이벤트를 반환한다.
4) 페이즈: MATCH_INIT, TURN_START, PRE_MOVE_ACTION, DICE_ROLL, MOVING, TILE_EVENT, COMBAT, TURN_END, MATCH_END.
   자동 페이즈는 dispatch 안의 루프가 입력이 필요한 지점까지 진행하고, 루프마다 GOAL 도달과 전멸을 먼저 검사한다.
5) 주사위는 SeededRNG(mulberry32) 를 쓰고 rngState 를 state 에 저장한다.
node:test 로 빙결 스킵 / 사망자 제외 / GOAL 즉시 승리 / 분기 폴백 / 잘못된 전이 테스트를 작성하고 모두 통과시켜라.
```

## Phase 2 — 헤드리스 시뮬레이션 & AI 봇 대전 ✅

**DoD**
- [x] `BotController.decide(state)` 가 합법 선택지(getAllowedActions, pending, getPlayableCards)만 보고 액션을 반환한다. 성향 4종.
- [x] `scripts/simulate.js` 1000판에서 교착 0, 예외 0, 무한 루프 가드 미발동.
- [x] 승리 유형·좌석·성향별 승률 리포트.
- [x] 좌석·선공 승률 45~55% (map_01 3000판 기준 선공 50.3%). 섬멸 비율은 Phase 4 로 이관.

**프롬프트**
```
src/ai/BotController.js 를 구현하라. 입력은 코어 state 와 합법 선택지뿐이다.
- 성향 프로필(BALANCED/RUSHER/AGGRESSIVE/CAUTIOUS)별 가중치: distance, heal, hazard, combat, risk, kill, death, cards{카테고리}, useThreshold, jitter.
- 갈림길: 후보마다 남은 이동력만큼 DFS(메모이즈)해 최고 착지 점수를 구한다. 점수 = 거리 단축 + 타일 효과 + 전투 기대값.
  전투 기대값은 CombatEngine.estimateCombat(6×6 주사위 열거, 크리/속성/반격 포함).
- 카드: (카드 × 대상 후보) 점수 − cost×0.6. useThreshold 미만이면 ROLL_DICE/PASS.
- 변주: 상태 해시로 시드한 별도 RNG 로 jitter 를 더한다(게임 RNG 는 건드리지 않음).
scripts/simulate.js 로 N판 자동 대전을 돌려 deadlock(액션 상한 초과/봇 무응답/거부), error, 승리 유형, 좌석·성향 승률을 JSON 으로 출력하라.
```

## Phase 3 — 2D 캔버스/웹 UI & 애니메이션 큐 ✅

**DoD**
- [x] HUD / 보드 캔버스 / 핸드 도크 / 전투 모달 / 이벤트 로그 레이아웃.
- [x] `AnimationQueue` 순차 재생, 1x/2x, 입력 잠금·해제, 스킵. ManualScheduler 로 테스트한다.
- [x] 분기 하이라이트 + 클릭/숫자키 선택, 카드 대상 선택(유닛/타일 클릭), 지나치기 조우 선택.
- [x] 사람 vs 봇, 봇 4인 관전이 브라우저에서 끝까지 진행되고 콘솔 오류가 없다.

**프롬프트**
```
src/ui/ 를 구현하라. 코어는 수정하지 말고 이벤트만 소비한다.
- AnimationQueue({scheduler, speed, onEvent, onLockChange, onIdle, soundBus}): 이벤트별 {durationMs, sfxKey} 테이블,
  대기 = durationMs/speed, 재생 중 locked=true, 큐가 비면 unlock+onIdle, skipAll(), 0ms 이벤트는 같은 틱에 묶어 처리.
- ViewModel: 큐가 재생한 시점까지의 위치/HP/상태를 보관하고, idle 때 최종 state 로 sync 한다.
- BoardRenderer(canvas): 좌표 기반 타일, 연결 화살표, 분기 점선, 워프 곡선, 말(플레이어 색·리더 링·HP바·상태 아이콘), 하이라이트 펄스, 트윈, 플로팅 텍스트, tileAt/unitAt 히트 테스트.
- DiceAnimator(눈금 굴림 → 최종 + 보정 내역), CombatModal(스탯/주사위/속성·크리·피해 팝업).
- SoundBus: SFX_DICE_ROLL, SFX_STEP_MOVE, SFX_BRANCH_OPEN, SFX_CARD_PLAY, SFX_HEAL, SFX_TRAP_HIT, SFX_COMBAT_HIT, SFX_CRIT_HIT, SFX_DEFEAT, SFX_VICTORY 키를 발행하고 Web Audio 신스로 재생한다.
Playwright 로 사람 vs 봇 경기를 끝까지 클릭해 진행하고 pageerror/console error 가 0 인지 확인하라.
```

## Phase 4 — 콘텐츠 확장 & 폴리싱 ⏳

**DoD**
- [x] 기본 맵 `map_01` 30칸 이상으로 확장 (53칸, 최단 37칸, 갈림길 3·순환 1·워프 1·후퇴 2·통과 피해 지름길). 구 맵은 `map_short` 로 보존.
- [ ] 맵 1~2종 추가. 평균 경기 길이 목표 **10~16라운드** (현재 10.2, 1차 목표였던 12~20 은 30턴 제한·레이스 위주 구조에서 과도해 하향).
- [x] 선공 승률 45~55% (50.3%), 성향별 ±8%p 이내 (47~53%), 파티별 ±8%p 이내 (47~53%) — 2인 3000판.
- [ ] 섬멸 승리 **5% 이상** (현재 0.4%. 턴당 1유닛 이동 구조상 10% 는 비현실적이라 하향). 후보: 몬스터 처치 보상 상향, 교전 시 추가 이동, 지나치기 조우 강제 칸.
- [ ] 캐릭터 12종 이상, 카드 30종 이상, 속성 시너지(같은 속성 2명 이상 오라), 반격·연타 크리 조건.
- [ ] 시드 + 액션 로그 기반 리플레이 저장/재생, 효과음 볼륨, 접근성(키보드 전용 플레이).
- [ ] 온라인 확장 대비: 액션 로그 직렬화/검증(서버 권위 dispatch).

**프롬프트**
```
Phase 4 콘텐츠·밸런스 작업을 하라.
1) data/maps/map_02.json 을 추가하고 data/maps/index.json 에 등록한다(START→GOAL 최단 30칸 이상, 갈림길 3곳 이상, 순환 1곳, 워프/후퇴 각 1곳 이상).
   DataValidator 경고 0 을 목표로 한다(의도한 순환 경고는 예외).
2) scripts/simulate.js 에 --map 옵션을 추가하고, 맵별로 1000판을 돌려 평균 라운드·승리 유형·좌석/성향 승률을 표로 출력한다.
3) 목표: 평균 10~16라운드, 선공 승률 45~55%, 섬멸 ≥5%. 미달이면 rules.json(에너지, 드로우, minDamageOnBreak, turnOrderCompensation)과
   몬스터 스탯을 조정하고, 조정 전후 수치를 PR 설명에 남긴다. 코드에 수치를 하드코딩하지 않는다.
4) 리플레이: {seed, players, actions[]} 를 JSON 으로 저장하고, 같은 입력으로 다시 dispatch 하면 이벤트 시퀀스가 동일함을 테스트한다.
5) 새 효과는 registerEffectOp 로 추가하고, DataValidator 의 op 목록과 BotController.effectScore 에 함께 반영한다.
```

---

## 헤드리스 시뮬레이션 러너 예시

```js
import { createGameState } from './src/core/GameState.js';
import { dispatch, getExpectedActor } from './src/core/TurnManager.js';
import { BotController } from './src/ai/BotController.js';

let state = createGameState({ seed: 'demo', data: bundle, players });   // bundle = 데이터 4종 + rules
const bots = Object.fromEntries(players.map((p) => [p.id, new BotController({ mode: p.botMode, seed: p.id })]));
for (let n = 0; state.phase !== 'MATCH_END'; n++) {
  if (n > 5000) throw new Error('deadlock');
  const actor = getExpectedActor(state) ?? players[0].id;     // MATCH_INIT 은 누구든 START_MATCH
  const r = dispatch(state, bots[actor].decide(state));
  if (!r.ok) throw new Error(r.events[0].reason);
  state = r.state;
}
console.log(state.result); // { type, winnerId, draw, turn, standings }
```
전체 버전: `scripts/simulate.js` (`runGame`, `runSimulation` export).
