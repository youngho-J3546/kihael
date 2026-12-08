// 렌더링용 뷰 모델: 최종 상태가 아닌 "애니메이션이 지금까지 재생한 시점"의 위치/HP 를 보관.
// 큐가 이벤트를 재생할 때마다 apply(e), 큐가 비면 syncFrom(state) 로 최종 상태와 일치시킨다.
export class ViewModel {
  constructor(state) { this.syncFrom(state); }

  syncFrom(state) {
    this.units = {};
    for (const u of Object.values(state.units)) {
      this.units[u.id] = {
        id: u.id, ownerId: u.ownerId, name: u.name, element: u.element, hp: u.hp, maxHp: u.baseStats.maxHp,
        tileId: u.currentTileId, alive: u.alive && u.hp > 0,
        statuses: [...u.buffs, ...u.debuffs].map((x) => x.id),
      };
    }
  }

  apply(e) {
    const u = this.units[e.unitId];
    switch (e.type) {
      case 'UNIT_STEP': if (u) u.tileId = e.to; break;
      case 'UNIT_WARPED': case 'UNIT_PUSHED': case 'UNIT_ADVANCED': if (u) u.tileId = e.to; break;
      case 'UNIT_DAMAGED': case 'UNIT_HEALED': if (u) u.hp = e.hp; break;
      case 'UNIT_DEFEATED': if (u) { u.hp = 0; u.alive = false; u.statuses = []; } break;
      case 'STATUS_APPLIED': if (u && !u.statuses.includes(e.statusId)) u.statuses.push(e.statusId); break;
      case 'STATUS_EXPIRED': if (u) u.statuses = u.statuses.filter((x) => x !== e.statusId); break;
      default: break;
    }
  }
}
