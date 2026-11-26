/* 끝내지 못한 주소/거리 채우기
   도착 처리는 좌표와 직선거리 추정치로 먼저 저장하고, 정확한 주소/도로거리는 그 뒤에 조회한다. 그 사이
   앱이 꺼지거나 화면이 새로 로드되면 "(확인중)"·추정치인 채로 영영 남았고(2026-10-19 기록), 조회가
   실패한 주소도 다시 시도하지 않았다(2026-11-06 출발지 "주소 정보 없음"). 여기서는 기록에 저장된 좌표로
   빠진 것만 골라 다시 조회한다. 하나 채울 때마다 저장하므로 중간에 끊겨도 다음 번에 이어진다.
   도착 직후의 정밀 계산도 이 함수를 그대로 쓴다. */

const ESTIMATE_NOTE = "⚠️ 거리 추정치(직선거리 기반)";
const RECOVER_MAX_TRIES = 15;                    // 좌표 자체에 주소/경로가 없는 경우 무한 재조회 방지
const RECOVER_MAX_DELAY_MS = 24 * 60 * 60 * 1000;

// 주소 한 쌍(도로명/지번)을 다시 조회해야 하는지 — 시골은 도로명만 비어있는 게 정상이라 "둘 다 빈 것"만 본다
function needsAddress(road, jibun) {
  const isPlaceholder = (a) => !!a && (a.includes('(확인중)') || a.includes('API오류') || a.startsWith('오프라인('));
  return isPlaceholder(road) || isPlaceholder(jibun) || (!road && !jibun);
}

function hasCoords(lat, lng) {
  return typeof lat === 'number' && typeof lng === 'number';
}

function offsetOf(r) {
  return r.offsetPercentUsed != null ? r.offsetPercentUsed : appState.settings.offsetPercent;
}

function totalFromLegs(r) {
  const raw = (r.waypoints || []).reduce((sum, w) => sum + w.legDistanceKm, 0) + r.finalLegKm;
  return Math.round((raw * (1 + (offsetOf(r) / 100))) * 10) / 10;
}

// 거리를 다시 계산해도 되는 기록인지 — 저장된 총거리가 구간 합과 다르면 직접 고친 값일 수 있어서 안 건드린다
function canRecalcDistance(r) {
  if (r.distanceEdited || typeof r.finalLegKm !== 'number') return false;
  return Math.abs(totalFromLegs(r) - r.distance) < 0.05;
}

// 이 기록에서 아직 채워야 하는 것 중 skip에 없는 첫 번째 항목. 없으면 null.
function nextRecoverTask(r, skip) {
  const waypoints = r.waypoints || [];
  const start = { lat: r.startLat, lng: r.startLng };
  const end = { lat: r.endLat, lng: r.endLng };
  const tasks = [];

  if (hasCoords(start.lat, start.lng) && needsAddress(r.startAddrRoad, r.startAddrJibun)) {
    tasks.push({ key: 'startAddr', type: 'addr', point: start, apply: (a) => { r.startAddrRoad = a.road; r.startAddrJibun = a.jibun; } });
  }
  if (hasCoords(end.lat, end.lng) && needsAddress(r.endAddrRoad, r.endAddrJibun)) {
    tasks.push({ key: 'endAddr', type: 'addr', point: end, apply: (a) => { r.endAddrRoad = a.road; r.endAddrJibun = a.jibun; } });
  }

  const distanceOk = canRecalcDistance(r);
  waypoints.forEach((w, idx) => {
    if (!hasCoords(w.lat, w.lng)) return;
    if (needsAddress(w.addrRoad, w.addrJibun)) {
      tasks.push({ key: `wpAddr${w.id}`, type: 'addr', point: w, wp: w, apply: (a) => { w.addrRoad = a.road; w.addrJibun = a.jibun; } });
    }
    const prev = idx > 0 ? waypoints[idx - 1] : start;
    if (distanceOk && w.legEstimated && hasCoords(prev.lat, prev.lng)) {
      tasks.push({ key: `wpLeg${w.id}`, type: 'leg', from: prev, point: w, wp: w, apply: (leg) => { w.legDistanceKm = leg.distanceKm; w.legEstimated = false; } });
    }
  });

  const lastPoint = waypoints.length > 0 ? waypoints[waypoints.length - 1] : start;
  if (distanceOk && r.finalLegEstimated && hasCoords(lastPoint.lat, lastPoint.lng) && hasCoords(end.lat, end.lng)) {
    tasks.push({ key: 'finalLeg', type: 'leg', from: lastPoint, point: end, apply: (leg) => { r.finalLegKm = leg.distanceKm; r.finalLegEstimated = false; } });
  }

  return tasks.find(t => !skip.has(t.key)) || null;
}

// 조회하는 동안 사용자가 경유지를 지우거나 거리를 고쳤을 수 있음 — 같은 일이 여전히 남아있을 때만 반영
function sameTaskStillPending(r, task, skip) {
  const now = nextRecoverTask(r, skip);
  if (!now || now.key !== task.key) return null;
  if (task.type === 'leg' && (now.from.lat !== task.from.lat || now.from.lng !== task.from.lng)) return null;
  return now;
}

async function recoverRecord(recordId) {
  const find = () => (appState.records || []).find(r => r.id === recordId);
  const skip = new Set(); // 이번에 실패했거나 반영하지 않은 항목
  let changed = 0;
  let failed = 0;

  while (true) {
    let r = find();
    if (!r) return;
    const task = nextRecoverTask(r, skip);
    if (!task) break;

    const result = task.type === 'addr'
      ? await getAddressesFromCoords(task.point.lat, task.point.lng)
      : await calculateDistance(task.from.lat, task.from.lng, task.point.lat, task.point.lng);

    if (reloadIfStale('주소/거리 채우기')) return;
    r = find();
    if (!r) return;
    const ok = task.type === 'addr' ? !needsAddress(result.road, result.jibun) : !result.estimated;
    const current = ok ? sameTaskStillPending(r, task, skip) : null;
    if (!current) {
      if (!ok) failed++;
      skip.add(task.key);
      continue;
    }

    if (current.type === 'leg') {
      // 처음 값을 남겨둠 — 이미 제출한 일지와 달라졌을 때 원래 거리를 확인할 수 있게
      if (!r.beforeRecover) r.beforeRecover = { distance: r.distance, note: r.note || '' };
      current.apply(result);
      r.distance = totalFromLegs(r);
      const anyEstimated = (r.waypoints || []).some(w => w.legEstimated) || r.finalLegEstimated;
      // 사용자가 직접 써둔 비고는 보존하고, 자동 경고 자리만 갱신
      if (!r.note || r.note.includes('추정치')) r.note = anyEstimated ? ESTIMATE_NOTE : "";
    } else {
      current.apply(result);
    }
    changed++;
    if (saveData() === false) return;
  }

  const r = find();
  if (!r) return;
  // 오프라인이어서 실패한 건 시도 횟수에 넣지 않음
  if (failed > 0 && navigator.onLine) {
    const tries = ((r.recover && r.recover.tries) || 0) + 1;
    r.recover = { tries, nextAt: Date.now() + Math.min(60000 * 2 ** (tries - 1), RECOVER_MAX_DELAY_MS) };
    saveData();
  } else if (failed === 0 && r.recover) {
    delete r.recover;
    saveData();
  }

  if (changed > 0 || failed > 0) diagLog(`주소/거리 채우기 record=${recordId} 반영${changed} 실패${failed} 거리=${r.distance}km`);
  if (changed > 0) {
    if (document.getElementById('tab-history').classList.contains('active')) renderHistory();
    if (waypointModalRecordId === recordId) renderWaypointModal();
  }
}

// 한 번에 하나씩만 처리 — 도착 직후 계산과 전체 훑기가 같은 기록을 동시에 건드리지 않게 줄을 세운다
let recoverQueue = Promise.resolve();

function queueRecover(job) {
  recoverQueue = recoverQueue.then(job).catch(e => diagLog(`주소/거리 채우기 오류: ${e && e.message}`));
  return recoverQueue;
}

function recoverUnfinishedRecords() {
  return queueRecover(async () => {
    if (!navigator.onLine || reloadIfStale('주소/거리 채우기')) return;
    const due = (appState.records || []).filter(r => {
      if (r.recover && (r.recover.tries >= RECOVER_MAX_TRIES || r.recover.nextAt > Date.now())) return false;
      return nextRecoverTask(r, new Set()) !== null;
    });
    for (const r of due.reverse()) { // 최근 기록부터
      if (!navigator.onLine) return;
      await recoverRecord(r.id);
    }
  });
}

window.addEventListener('load', () => setTimeout(recoverUnfinishedRecords, 3000));
window.addEventListener('online', () => recoverUnfinishedRecords());
document.addEventListener('visibilitychange', () => { if (!document.hidden) recoverUnfinishedRecords(); });
setInterval(recoverUnfinishedRecords, 5 * 60 * 1000);
