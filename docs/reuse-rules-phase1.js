/* ─────────────────────────────────────────────────────────────────────────
 * 인사이트 재사용 탐지 — 1단계 규칙 4개 (2026-12-08) · 초안
 *
 * index.html 에 그대로 붙일 블록이다. 별도 파일로는 돌지 않는다 —
 * loanData · arData · cfData · todayKST() · addDays() · _supa 같은 전역을 쓴다.
 *
 * 설계 원칙(⑮ 보드)
 *   · 탐지는 '제안'까지다. 재사용 횟수는 사람이 '맞습니다'를 누른 횟수다.
 *   · A(적용 재사용)와 B(재발 감지)를 섞지 않는다. R4 만 B 다.
 *   · 1단계는 결정론적 규칙만. 지문 유사도 없음, 서버 배치 없음.
 *
 * ⚠ 1단계 점수는 최대 0.80 이다 — 지문(0.20)이 아직 없기 때문이다.
 *   따라서 **'한 번 누르면 적용'(≥0.90) 등급은 1단계에 존재하지 않는다.**
 *   전부 사람이 카드에서 확인한다. 2단계에서 지문이 붙어야 0.90 이 나온다.
 * ───────────────────────────────────────────────────────────────────────── */

/* ── 설정 ─────────────────────────────────────────────────────────────── */

const REUSE_W = { trigger: 0.45, target: 0.25, fingerprint: 0.20, timing: 0.10 };
const REUSE_MIN_SCORE   = 0.70;   // 이 아래는 숨긴다(월간 리뷰의 '약한 유사' 목록에만)
const REUSE_MUTE_DAYS   = 30;     // 기각하면 이 기간 같은 후보를 다시 올리지 않는다
const REUSE_MAX_CARDS   = 5;      // 한 화면에 쌓이지 않게

/* 심사 리드타임 기본값(주). 대출별 값이 있으면 그것을 쓴다.
   ⚠ LOAN_FIELDS 에 아직 없는 필드다. R1 을 켜려면 두 줄을 추가해야 한다:
       { k:'extendWeeks', label:'연장 심사(주)', type:'num', xls:['연장 심사(주)'] },
       { k:'newWeeks',    label:'신규 심사(주)', type:'num', xls:['신규 심사(주)'] },
   보수적으로 상한을 기본값으로 둔다(4~6주 → 6, 8~12주 → 12). */
const REUSE_DEFAULT_EXTEND_WEEKS = 6;
const REUSE_DEFAULT_NEW_WEEKS    = 12;

/* ── 대상 키 ──────────────────────────────────────────────────────────────
 * DB 의 UNIQUE (insight_id, target_type, target_key) 에 쓰인다.
 * ⚠ 배열 인덱스는 절대 쓰지 않는다 — splice 로 밀리면 다른 대출을 가리키고,
 *   그 순간 재사용 카운트가 엉뚱한 건에 붙는다. */
function reuseLoanKey(L) {
  const acct = String(L.account || '').replace(/\s/g, '');
  if (acct) return `${(L.bank || '').trim()}|${acct}`;
  /* 계좌가 비면 은행+상품+실행일로. 셋 다 비면 만기일까지 섞는다. */
  return [(L.bank || '').trim(), (L.product || '').trim(), L.startDate || '', L.dueDate || ''].join('|');
}
/* 매출채권은 이미 쓰는 키가 있다(arRowKey 근처, partner|start|expected|due_date).
   같은 규칙을 따라야 시트 재동기화 후에도 키가 유지된다. */
function reuseArKey(r) {
  return [String(r.partner || ''), String(r.start || ''),
          Math.round(Number(r.expected) || 0), String(r.due_date || '')].join('|');
}

/* ── 작은 도구 ───────────────────────────────────────────────────────────── */
function _rrDays(fromYmd, toYmd) {           // to - from, 일 단위
  const a = new Date(fromYmd + 'T00:00:00+09:00');
  const b = new Date(toYmd   + 'T00:00:00+09:00');
  return Math.round((b - a) / 86400000);
}
function _rrNum(v) { const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : 0; }
function _rrQuarter(ymd) {                   // '2027-03-02' → '2027Q1'
  const y = ymd.slice(0, 4), m = Number(ymd.slice(5, 7));
  return `${y}Q${Math.floor((m - 1) / 3) + 1}`;
}

/* ─────────────────────────────────────────────────────────────────────────
 * R1 · 결정 기한 임박 — A(적용 재사용)
 *   조건: 만기 − 심사 리드타임 ≤ 오늘 + warn_days
 *   왜: 만기가 아니라 심사 기간이 결정 기한을 정한다. 이 인사이트는 대출 전건에 그대로 쓰인다.
 * ───────────────────────────────────────────────────────────────────────── */
function ruleLoanDecisionDue(params = {}) {
  const warn  = Number(params.warn_days) > 0 ? Number(params.warn_days) : 30;
  const today = todayKST();
  const out   = [];

  for (const L of (Array.isArray(loanData) ? loanData : [])) {
    if (!L.dueDate) continue;
    /* 마이너스한도는 만기 개념이 달라 제외한다(한도 갱신은 별도 규칙). */
    if (String(L.repay || '') === '마이너스한도') continue;

    const weeks    = _rrNum(L.extendWeeks) > 0 ? _rrNum(L.extendWeeks) : REUSE_DEFAULT_EXTEND_WEEKS;
    const decideBy = addDays(L.dueDate, -Math.round(weeks * 7));
    const dday     = _rrDays(today, decideBy);
    if (dday > warn) continue;                       // 아직 멀었다

    out.push({
      target_type: 'loan',
      target_key : reuseLoanKey(L),
      timing     : true,                             // 시점성(만기) 일치 → 0.10 가산
      label      : `${(L.bank || '').trim()} ${(L.product || '').trim()}`.trim() || '(이름 없는 대출)',
      detail     : `만기 ${L.dueDate} · 심사 ${weeks}주 → 결정 기한 ${decideBy}`,
      urgency    : dday,                             // 음수면 이미 지남
      apply      : { decideBy, weeks, balance: _rrNum(L.balance) },
    });
  }
  /* 급한 것부터 */
  return out.sort((a, b) => a.urgency - b.urgency);
}

/* ─────────────────────────────────────────────────────────────────────────
 * R2 · 회수일 공란 — A
 *   조건: 회수예정일이 비었고 잔액 ≥ min_amount
 *   왜: 회수일이 없으면 예정 행이 안 생기고, 궤적에 한 줄도 안 들어간다.
 *   ⚠ 건별로 카드를 띄우면 수십 장이 된다 → 거래처로 묶는다.
 * ───────────────────────────────────────────────────────────────────────── */
function ruleArNoDate(params = {}) {
  const min = Number(params.min_amount) > 0 ? Number(params.min_amount) : 10000000;
  const byPartner = new Map();

  for (const r of (Array.isArray(arData) ? arData : [])) {
    if (String(r.due_date || '').trim()) continue;                 // 날짜가 있으면 대상 아님
    if (String(r.collect_date || '').trim()) continue;             // 이미 회수된 건
    const remain = _rrNum(r.remaining) || (_rrNum(r.expected) - _rrNum(r.collected));
    if (remain < min) continue;

    const p = String(r.partner || '(거래처 없음)');
    const g = byPartner.get(p) || { sum: 0, n: 0, first: r };
    g.sum += remain; g.n += 1;
    byPartner.set(p, g);
  }

  return [...byPartner.entries()]
    .map(([partner, g]) => ({
      target_type: 'ar',
      target_key : `partner:${partner}`,            // 거래처 단위로 한 번만 센다
      timing     : false,                           // 시점성 없음 → 점수 0.70
      label      : partner,
      detail     : `회수일 없는 채권 ${g.n}건 · ${(g.sum / 1e8).toFixed(1)}억 — 궤적에 반영되지 않음`,
      urgency    : -g.sum,
      apply      : { amount: g.sum, count: g.n, sampleKey: reuseArKey(g.first) },
    }))
    .sort((a, b) => a.urgency - b.urgency);
}

/* ─────────────────────────────────────────────────────────────────────────
 * R3 · 만기 집중 — A
 *   조건: 같은 분기에 만기가 per_quarter 건 이상 또는 합계 ≥ min_sum
 *   왜: 저점을 만드는 건 영업이 아니라 만기다. 한 점에 몰리면 저점이 그 날로 끌려온다.
 * ───────────────────────────────────────────────────────────────────────── */
function ruleLoanMaturityCluster(params = {}) {
  const perQ   = Number(params.per_quarter) > 0 ? Number(params.per_quarter) : 2;
  const minSum = Number(params.min_sum)     > 0 ? Number(params.min_sum)     : 500000000;
  const today  = todayKST();
  const byQ    = new Map();

  for (const L of (Array.isArray(loanData) ? loanData : [])) {
    if (!L.dueDate || L.dueDate < today) continue;                 // 지난 만기는 제외
    if (String(L.repay || '') === '마이너스한도') continue;
    const q = _rrQuarter(L.dueDate);
    const g = byQ.get(q) || { sum: 0, items: [] };
    g.sum += _rrNum(L.balance);
    g.items.push(L);
    byQ.set(q, g);
  }

  return [...byQ.entries()]
    .filter(([, g]) => g.items.length >= perQ || g.sum >= minSum)
    .map(([q, g]) => ({
      target_type: 'loan',
      target_key : `quarter:${q}`,
      timing     : true,
      label      : `${q} 만기 집중`,
      detail     : `${g.items.length}건 · ${(g.sum / 1e8).toFixed(2)}억 — ` +
                   g.items.map(L => (L.bank || '').trim()).filter(Boolean).join(' · '),
      urgency    : -g.sum,
      apply      : { quarter: q, count: g.items.length, sum: g.sum },
    }))
    .sort((a, b) => a.urgency - b.urgency);
}

/* ─────────────────────────────────────────────────────────────────────────
 * R4 · 안전선 하회 지속 — B(재발 감지) · 레버리지 카운트에서 빠진다
 *
 * ⚠ 설계와 달라진 점 — 꼭 읽을 것
 *   설계안은 "저점이 안전선 아래인 주가 N주 연속"이었다. 그런데 **주별 저점이 어디에도
 *   저장돼 있지 않다.** 주간 리포트는 메일로 나가고 email_log 는 메타데이터만 남긴다.
 *   그래서 '과거 N주'를 셀 근거가 지금은 없다.
 *   1단계에서는 **앞으로의 궤적 안에서** 연속 주수를 센다(예측 기반 재발).
 *   과거 기준으로 바꾸려면 주간 저점 스냅샷 테이블이 먼저다 — 2단계.
 * ───────────────────────────────────────────────────────────────────────── */
function ruleFloorBreachStreak(params = {}) {
  const needWeeks = Number(params.weeks) > 0 ? Number(params.weeks) : 3;
  const floor     = (typeof dlFloor === 'function') ? dlFloor() : 0;
  if (!(floor > 0)) return [];

  let S;
  try {
    const today  = todayKST();
    const wStart = addDays(today, -((new Date(today + 'T00:00:00+09:00').getDay() + 6) % 7)); // 월요일
    /* ⚠ 인자 순서는 호출부(주간 리포트)와 반드시 같아야 한다. 바뀌면 숫자가 조용히 틀어진다. */
    S = computeWeeklyCashSeries(wStart, cfData, initCashEff(), FX_ADJ, today,
                                (typeof WKRPT_HORIZON_DAYS !== 'undefined' ? WKRPT_HORIZON_DAYS : 56),
                                fxAdjAt(addDays(wStart, -1)));
  } catch (e) {
    console.warn('[R4] 궤적 계산 실패:', e?.message || e);
    return [];
  }
  if (!S || !Array.isArray(S.dates)) return [];

  /* 7일씩 묶어 그 주의 최솟값을 본다 */
  const weeks = [];
  for (let i = 0; i < S.dates.length; i += 7) {
    const slice = S.projVals.slice(i, i + 7).filter(v => v !== null && v !== undefined);
    if (!slice.length) continue;
    weeks.push({ from: S.dates[i], to: S.dates[Math.min(i + 6, S.dates.length - 1)], low: Math.min(...slice) });
  }

  /* 가장 긴 연속 구간 하나만 낸다 — 주마다 카드를 띄우면 소음이다 */
  let best = null, run = [];
  for (const w of weeks) {
    if (w.low < floor) { run.push(w); if (!best || run.length > best.length) best = run.slice(); }
    else run = [];
  }
  if (!best || best.length < needWeeks) return [];

  const low = Math.min(...best.map(w => w.low));
  return [{
    target_type: 'cf',
    target_key : `streak:${best[0].from}~${best[best.length - 1].to}`,
    timing     : false,
    label      : `안전선 아래 ${best.length}주 연속 예상`,
    detail     : `${best[0].from} ~ ${best[best.length - 1].to} · 최저 ${(low / 1e8).toFixed(2)}억 ` +
                 `(안전선 ${(floor / 1e8).toFixed(2)}억)`,
    urgency    : low - floor,
    apply      : { weeks: best.length, low, floor },
  }];
}

/* ── 규칙 표 ─────────────────────────────────────────────────────────────── */
const REUSE_RULES = {
  R1: ruleLoanDecisionDue,
  R2: ruleArNoDate,
  R3: ruleLoanMaturityCluster,
  R4: ruleFloorBreachStreak,
};

/* ── 공통 러너 ────────────────────────────────────────────────────────────
 * 화면 진입 시 호출한다. 서버 배치 없음 — 데이터가 이미 메모리에 있다.
 *   const cands = await runReuseRules({ targetType: 'loan' });   // 대출 탭
 *   const cands = await runReuseRules();                         // 인사이트 로그
 * ───────────────────────────────────────────────────────────────────────── */
async function runReuseRules(opts = {}) {
  if (!_supa) return [];

  let insights, triggers, uses;
  try {
    const [a, b, c] = await Promise.all([
      _supa.from('insight').select('id, title, kind, status, action, owner, due, retired_at').is('retired_at', null),
      _supa.from('insight_trigger').select('insight_id, rule_code, target_type, params, enabled').eq('enabled', true),
      _supa.from('insight_use').select('insight_id, target_type, target_key, approved, last_rejected_at, rejected_count'),
    ]);
    if (a.error || b.error || c.error) throw (a.error || b.error || c.error);
    insights = a.data || []; triggers = b.data || []; uses = c.data || [];
  } catch (e) {
    console.warn('[reuse] 조회 실패:', e?.message || e);
    return [];                                   // 조용히 비운다 — 화면이 깨지면 안 된다
  }

  const byId   = new Map(insights.map(i => [i.id, i]));
  const useMap = new Map(uses.map(u => [`${u.insight_id}|${u.target_type}|${u.target_key}`, u]));
  const muteMs = REUSE_MUTE_DAYS * 86400000;
  const now    = Date.now();
  const out    = [];

  for (const t of triggers) {
    const ins = byId.get(t.insight_id);
    if (!ins) continue;                                           // 퇴역했거나 지워진 인사이트
    if (opts.targetType && t.target_type !== opts.targetType) continue;
    const fn = REUSE_RULES[t.rule_code];
    if (typeof fn !== 'function') continue;

    let hits = [];
    try { hits = fn(t.params || {}) || []; }
    catch (e) { console.warn(`[reuse] ${t.rule_code} 실패:`, e?.message || e); continue; }

    for (const h of hits) {
      const u = useMap.get(`${ins.id}|${h.target_type}|${h.target_key}`);
      if (u?.approved) continue;                                  // 이미 센 건 — 중복 카운트 금지
      if (u && !u.approved && u.last_rejected_at &&
          now - new Date(u.last_rejected_at).getTime() < muteMs) continue;   // 30일 침묵

      /* 1단계 점수: 촉발(0.45) + 대상유형(0.25) + 시점성(0.10). 지문은 2단계. */
      const score = REUSE_W.trigger + REUSE_W.target + (h.timing ? REUSE_W.timing : 0);
      if (score < REUSE_MIN_SCORE) continue;

      out.push({
        insight   : ins,
        rule_code : t.rule_code,
        kind      : ins.kind,                                     // 'A' | 'B'
        score     : Number(score.toFixed(2)),
        /* 효과가 없었던 인사이트도 제시하되 경고를 붙인다 */
        warnNoEffect : ins.status === '효과없음',
        rejectedBefore: u?.rejected_count || 0,
        ...h,
      });
    }
  }

  return out.sort((a, b) => (b.score - a.score) || (a.urgency - b.urgency))
            .slice(0, opts.limit || REUSE_MAX_CARDS);
}

/* ── 승인 · 기각 ──────────────────────────────────────────────────────────
 * ⚠ 재사용 횟수는 여기서만 늘어난다. 사람이 버튼을 눌러야 한 줄이 생긴다.
 *   아래 두 함수 밖에서 insight_use 에 쓰지 말 것.
 *
 * 증감이 읽기-쓰기 두 번이라 동시 클릭에 취약하다. 1단계는 사용자가 한 명이라 괜찮고,
 * 늘어나면 Postgres 함수(increment_reuse_reject)로 옮긴다.
 * ───────────────────────────────────────────────────────────────────────── */
async function approveReuse(insightId, targetType, targetKey, extra = {}) {
  const email = currentUserEmail;
  if (!email) { alert('로그인이 필요합니다.'); return false; }
  const { error } = await _supa.from('insight_use').upsert({
    insight_id : insightId,
    target_type: targetType,
    target_key : targetKey,
    approved   : true,
    approved_at: new Date().toISOString(),
    decided_by : email,
    metric_after: extra.metricAfter ?? null,
    note       : extra.note || null,
  }, { onConflict: 'insight_id,target_type,target_key' });
  if (error) { alert('적용 실패: ' + (error.message || error)); return false; }
  try { logAudit('data_modify', `인사이트 적용: ${targetType}/${targetKey}`); } catch (e) {}
  return true;
}

async function rejectReuse(insightId, targetType, targetKey) {
  const email = currentUserEmail;
  if (!email) { alert('로그인이 필요합니다.'); return false; }

  const { data: prev } = await _supa.from('insight_use')
    .select('id, rejected_count').eq('insight_id', insightId)
    .eq('target_type', targetType).eq('target_key', targetKey).maybeSingle();

  const row = {
    insight_id : insightId,
    target_type: targetType,
    target_key : targetKey,
    approved   : false,
    decided_by : email,
    rejected_count  : (prev?.rejected_count || 0) + 1,
    last_rejected_at: new Date().toISOString(),
  };
  const { error } = await _supa.from('insight_use')
    .upsert(row, { onConflict: 'insight_id,target_type,target_key' });
  if (error) { alert('처리 실패: ' + (error.message || error)); return false; }
  return true;
}

/* ── 후보 정확도 ─────────────────────────────────────────────────────────
 * 인사이트 로그 상단에 쓴다. 탐지기 자신도 적중도로 평가받는다.
 * 60% 아래로 떨어지면 임계(REUSE_MIN_SCORE)를 올린다. */
async function reusePrecision() {
  const { data, error } = await _supa.from('insight_use').select('approved, rejected_count');
  if (error || !data) return null;
  const ok = data.filter(r => r.approved).length;
  const no = data.reduce((a, r) => a + (r.rejected_count || 0), 0);
  return (ok + no) ? { ok, no, rate: ok / (ok + no) } : null;
}
