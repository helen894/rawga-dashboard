/**
 * loan-match — 대출 행 매칭·형변환·검증의 순수 로직
 *
 * Edge(index.ts)와 테스트(scripts/test-loan-ingest-match.mjs)가 **같은 코드**를 본다.
 * 사본을 만들면 배포본과 테스트가 갈린다(clobe-validate.mjs 와 같은 이유로 분리).
 *
 * ⚠ 매칭키로 balance+rate 를 쓰면 안 된다.
 *   자동 갱신이 바꾸려는 값이 바로 그 둘이라, 한 번 갱신하면 다음 실행에서 그 행을 못 찾는다.
 *   그래서 1순위 clobeId, 2순위 (은행 + 계좌 뒷4자리) 로 맞춘다.
 *   balance+rate 는 **옛 호출을 깨지 않기 위한 폴백**으로만 남긴다.
 *
 * ⚠ 뒷 3자리로는 충돌한 전례가 있다(기업 4021/1021). 반드시 4자리 + 은행.
 */

/* 계좌 뒷4자리 — 마스킹·하이픈을 걷어내고 끝의 숫자 4개.
   "810116-04-597409" → 7409 / "**********7409" → 7409 / "487-060219-32-00033" → 0033
   노출 자리가 4개 미만이면 판별 불가로 보고 null (엉뚱한 계좌와 맞는 것보다 못 찾는 게 낫다). */
export function loanTail4(s) {
  const d = String(s ?? '').replace(/\D/g, '');
  return d.length >= 4 ? d.slice(-4) : null;
}

/* 은행 식별 — "국민은행" / "KB국민" / "우리은행(중진공)" 처럼 표기가 흔들려
   한글 앞 2글자만 본다. 뽑을 수 없으면 null 이고, 그때는 은행 비교를 건너뛴다. */
export function loanBankKey(s) {
  const m = String(s ?? '').match(/[가-힣]{2}/);
  return m ? m[0] : null;
}

/* 자동 갱신이 덮어도 되는 칸. 여기 없는 키는 **무시**한다 —
   대출구분·자금용도·금리유형·상환방식·담보·차환계획·비고는 사람이 적은 값이라 기계가 건드리지 않는다. */
export const LOAN_SETTABLE = {
  clobeId:    'id',
  balance:    'num',
  principal:  'num',
  limit:      'num',   // 약정 한도. 기성 대출은 한도와 인출누계가 달라 칸을 나눈다
  rate:       'rate',
  intAmount:  'num',
  intDay:     'day',
  account:    'str',
  intAccount: 'str',
  startDate:  'date',
  dueDate:    'date',
};

const isYmd = (v) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return false;
  const d = new Date(String(v) + 'T00:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === String(v);
};

export function loanNum(v) {
  if (v === '' || v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  const n = parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? 0 : n;
}

/* 형변환 + 범위 검사. { ok, value } 또는 { ok:false, error }.
   범위를 두는 이유: 잘못된 값이 들어와도 Edge 는 그대로 저장한다. 한 번 저장되면
   화면·예정 파이프·주간 메일이 전부 그 값을 쓴다. 입구에서 막는 게 유일한 방어선이다. */
export function coerceLoanField(k, v) {
  const t = LOAN_SETTABLE[k];
  if (!t) return { ok: false, error: `덮을 수 없는 칸: ${k}` };
  if (t === 'str')  return { ok: true, value: String(v ?? '').trim() };
  if (t === 'date') {
    const s = String(v ?? '').trim();
    if (s === '') return { ok: true, value: '' };
    return isYmd(s) ? { ok: true, value: s } : { ok: false, error: `${k}: 날짜 형식이 아님 (${v})` };
  }
  if (t === 'id') {
    const n = loanNum(v);
    return Number.isInteger(n) && n > 0 ? { ok: true, value: n } : { ok: false, error: `clobeId 는 양의 정수여야 함 (${v})` };
  }
  if (t === 'day') {
    const n = Math.round(loanNum(v));
    return n >= 1 && n <= 31 ? { ok: true, value: n } : { ok: false, error: `intDay 는 1~31 (${v})` };
  }
  if (t === 'rate') {
    const n = loanNum(v);
    /* 0% 는 '모름'을 0 으로 적은 것일 때가 많고, 30% 넘는 기업대출은 없다. 둘 다 막는다. */
    return n > 0 && n < 30 ? { ok: true, value: n } : { ok: false, error: `금리 범위를 벗어남 (${v})` };
  }
  const n = loanNum(v);
  return n >= 0 && n < 1e13 ? { ok: true, value: Math.round(n) } : { ok: false, error: `${k}: 금액 범위를 벗어남 (${v})` };
}

/* 매칭. 돌려주는 것:
     { row, how }                 찾음
     { ambiguous: n, how }        둘 이상
     { notFound: true, how }      없음
     { error }                    매칭키 자체가 부족  */
export function matchLoanRow(rows, m) {
  const list = Array.isArray(rows) ? rows : [];

  /* 1순위 — clobeId */
  const mid = m?.clobeId != null && m.clobeId !== '' ? String(loanNum(m.clobeId)) : null;
  if (mid) {
    const hits = list.filter((r) => r?.clobeId != null && r.clobeId !== '' && String(loanNum(r.clobeId)) === mid);
    if (hits.length === 1) return { row: hits[0], how: 'clobeId' };
    if (hits.length > 1)   return { ambiguous: hits.length, how: 'clobeId' };
    /* 0건이면 아직 clobeId 가 안 심긴 첫 실행일 수 있다 → 계좌 폴백으로 내려간다 */
  }

  /* 2순위 — 은행 + 계좌 뒷4자리 */
  if (m?.account) {
    const t = loanTail4(m.account);
    if (!t) return { error: '계좌 뒷4자리를 못 뽑음 (노출 자리 4개 미만)' };
    const bk = loanBankKey(m.bank);
    const hits = list.filter((r) => {
      if (loanTail4(r?.account) !== t) return false;
      if (bk) { const rb = loanBankKey(r?.bank); if (rb && rb !== bk) return false; }
      /* ⚠ 다른 clobeId 가 이미 박힌 행은 제외한다. 안 그러면 A 계좌의 갱신이
         B 계좌 행을 다시 연결해 버린다(뒷4자리가 우연히 같을 때). */
      if (r?.clobeId != null && r.clobeId !== '' && mid && String(loanNum(r.clobeId)) !== mid) return false;
      return true;
    });
    if (hits.length === 1) return { row: hits[0], how: mid ? '뒷4자리(clobeId 첫 연결)' : '뒷4자리' };
    if (hits.length > 1)   return { ambiguous: hits.length, how: '뒷4자리' };
    return { notFound: true, how: '뒷4자리' };
  }

  /* 3순위 — 옛 호출 호환. balance+rate. 새 코드에서 쓰지 말 것. */
  if (m?.balance != null && m?.rate != null) {
    const hits = list.filter((r) =>
      Math.round(loanNum(r?.balance)) === Math.round(loanNum(m.balance)) &&
      Math.abs(loanNum(r?.rate) - loanNum(m.rate)) < 0.0001);
    if (hits.length === 1) return { row: hits[0], how: 'balance+rate(레거시)' };
    if (hits.length > 1)   return { ambiguous: hits.length, how: 'balance+rate(레거시)' };
    return { notFound: true, how: 'balance+rate(레거시)' };
  }

  return { error: 'clobeId · account · (balance+rate) 중 하나는 있어야 함' };
}

/* set 을 행에 적용한 diff. 같은 값이면 비운다(재실행해도 안전 = 멱등).
   { diff, errors } — errors 가 있으면 그 칸만 건너뛴다(부분 성공). */
export function diffLoanRow(row, set) {
  const diff = {}, errors = [];
  for (const [k, raw] of Object.entries(set ?? {})) {
    if (!(k in LOAN_SETTABLE)) continue;                 // 사람 칸은 조용히 무시
    const c = coerceLoanField(k, raw);
    if (!c.ok) { errors.push(c.error); continue; }
    const t = LOAN_SETTABLE[k];
    const before = (t === 'str' || t === 'date') ? String(row?.[k] ?? '').trim()
                 : (t === 'rate')               ? loanNum(row?.[k])
                 :                                Math.round(loanNum(row?.[k]));
    const after  = (t === 'rate') ? c.value : c.value;
    const same = (t === 'rate') ? Math.abs(before - after) < 0.0001 : before === after;
    if (same) continue;
    diff[k] = { from: row?.[k] ?? null, to: after };
  }
  return { diff, errors };
}
