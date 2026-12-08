// 이벤트 → 사람이 읽는 로그 문장 (null 이면 로그 생략)
const STATUS_KO = { freeze: '빙결', stun: '기절', no_move: '속박', poison: '독', burn: '화상', slow: '둔화', weaken: '약화', vulnerable: '취약', shield: '보호막', guard: '수호', rage: '격노', counter: '반격 태세' };
const PHASE_KO = {
  MATCH_INIT: '경기 준비', TURN_START: '턴 시작', PRE_MOVE_ACTION: '이동 전 행동', DICE_ROLL: '주사위', MOVING: '이동',
  TILE_EVENT: '타일 이벤트', COMBAT: '전투', TURN_END: '턴 종료', MATCH_END: '경기 종료',
};
export const phaseKo = (p) => PHASE_KO[p] ?? p;
export const statusKo = (id) => STATUS_KO[id] ?? id;

export function formatEvent(e, s) {
  const un = (id) => s.units[id]?.name ?? id;
  const pn = (id) => s.players[id]?.name ?? id;
  const card = (id) => s.defs.abilities[id]?.name ?? id;
  switch (e.type) {
    case 'MATCH_STARTED': return `🎲 경기 시작 — 맵 ${s.map.name}`;
    case 'FIRST_PLAYER_DECIDED': return `선공: ${pn(e.playerId)}`;
    case 'TURN_ORDER_COMPENSATION': return `⚖ 후공 보정: ${pn(e.playerId)} ${[e.steps && `출발 +${e.steps}칸`, e.energy && `에너지 +${e.energy}`, e.cards && `카드 +${e.cards}`].filter(Boolean).join(', ')}`;
    case 'TURN_STARTED': return `── ${e.turn}턴 · ${pn(e.playerId)} 차례 ──`;
    case 'CARDS_DRAWN': return `${pn(e.playerId)} 카드 ${e.cards.length}장 드로우`;
    case 'DECK_RESHUFFLED': return `${pn(e.playerId)} 덱 재셔플 (${e.deckSize}장)`;
    case 'CARD_USED': return `🃏 ${pn(e.playerId)}: [${card(e.cardId)}]${e.targetId ? ` → ${un(e.targetId)}` : ''}`;
    case 'TARGET_FALLBACK': return `대상 자동 변경 → ${e.chosen != null ? (s.units[e.chosen] ? un(e.chosen) : `타일 ${e.chosen}`) : '없음'}`;
    case 'DICE_ROLLED': return `🎲 ${un(e.unitId)} 이동 주사위 ${e.dice.join('+') || '-'} ⇒ ${e.value}${e.fallback ? ' (가중치 폴백)' : ''}`;
    case 'MOVE_SKIPPED': return `⛔ ${un(e.unitId)} 이동 불가 (${e.reason === 'IMMOBILE' ? '빙결/속박' : '이동력 0'})`;
    case 'TURN_SKIPPED': return `⛔ ${pn(e.playerId)} 턴 스킵 (행동 불가)`;
    case 'BRANCH_CHOSEN': return `↗ 갈림길: ${e.tileId}번 방향`;
    case 'BRANCH_FALLBACK': return `갈림길 기본 경로 선택 (${e.chosen})`;
    case 'LOOP_DETECTED': return `🔁 순환 구간 재진입 (${e.tileId})`;
    case 'MOVE_GUARD_HALT': return `이동 스텝 상한 도달 — 정지`;
    case 'PASS_ENCOUNTER_ENGAGED': return `⚔ ${un(e.unitId)} 이(가) ${un(e.targetId)} 을(를) 습격!`;
    case 'PASS_ENCOUNTER_SKIPPED': return `${un(e.unitId)} 지나침`;
    case 'TILE_EVENT': return ['NORMAL', 'START', 'BRANCH'].includes(e.tileType) ? null : `📍 ${un(e.unitId)} → ${e.tileId}번 (${e.tileType})`;
    case 'TRAP_TRIGGERED': return `⚠ 함정 발동!`;
    case 'UNIT_HEALED': return `💚 ${un(e.unitId)} HP +${e.amount} (${e.hp}/${e.maxHp})`;
    case 'UNIT_DAMAGED': return `💥 ${un(e.unitId)} HP -${e.amount} (${e.hp}/${e.maxHp})${e.source === 'PASS_HAZARD' ? ' · 통과 피해' : ''}`;
    case 'SHIELD_ABSORBED': return `◈ ${un(e.unitId)} 보호막이 ${e.absorbed} 흡수`;
    case 'STATUS_APPLIED': return `${un(e.unitId)} ${statusKo(e.statusId)} 부여 (${e.expires === 'COMBAT' ? '전투 중' : `${e.duration}턴`})`;
    case 'STATUS_EXPIRED': return `${un(e.unitId)} ${statusKo(e.statusId)} 해제`;
    case 'UNIT_WARPED': return `🌀 ${un(e.unitId)} 순간이동 ${e.from} → ${e.to}`;
    case 'UNIT_PUSHED': return `⤺ ${un(e.unitId)} ${e.steps}칸 후퇴 (${e.from} → ${e.to})`;
    case 'UNIT_ADVANCED': return `⤻ ${un(e.unitId)} ${e.steps}칸 전진 (${e.from} → ${e.to})`;
    case 'PASSIVE_TRIGGERED': return `✨ ${un(e.unitId)} 패시브 [${s.defs.passives[e.passiveId]?.name ?? e.passiveId}]`;
    case 'COMBAT_START': return `⚔ 전투: ${e.attacker.name} vs ${e.defender.name}`;
    case 'COMBAT_DAMAGE_CALC': return `${e.isCounter ? '↺ 반격 ' : ''}${e.atkPower} vs ${e.defPower}${e.elementMult !== 1 ? ` ×${e.elementMult}` : ''}${e.crit ? ` CRIT×${e.critMult}` : ''} ⇒ ${e.damage} 피해`;
    case 'DEFENSE_BROKEN': return `🛡 방어 붕괴!`;
    case 'MONSTER_DEFEATED': return `🏆 몬스터 처치!`;
    case 'UNIT_DEFEATED': return `☠ ${un(e.unitId)} 쓰러짐 (퇴장)`;
    case 'VICTORY_BONUS': return `보상: ${e.drawCards ? `카드 ${e.drawCards}장 ` : ''}${e.heal ? `HP +${e.heal}` : ''}`.trim();
    case 'LEADER_CHANGED': return `👑 리더 교체 → ${un(e.to)}`;
    case 'PARTY_WIPED': return `💀 ${pn(e.playerId)} 파티 전멸`;
    case 'CARD_DISCARDED': return `${pn(e.playerId)} 의 [${card(e.cardId)}] 버려짐`;
    case 'EFFECT_WARNING': return `⚠ 효과 경고: ${e.reason}${e.op ? ` (${e.op})` : ''}`;
    case 'GOAL_REACHED': return `🏁 ${un(e.unitId)} 결승점 도달!`;
    case 'ROUND_ADVANCED': return null;
    case 'MATCH_ENDED': {
      const r = e.result;
      const how = { RACE: '레이스 승리', ANNIHILATION: '섬멸 승리', TURN_LIMIT: '턴 제한 판정' }[r.type];
      return r.draw ? `🏳 무승부 (${how})` : `🏆 ${pn(r.winnerId)} 승리! (${how})`;
    }
    case 'INVALID_TRANSITION': case 'INVALID_ACTION': return `✖ ${e.reason}`;
    default: return null;
  }
}
