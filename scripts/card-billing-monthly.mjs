#!/usr/bin/env node
/**
 * card-billing-monthly — 청구가 확정된 달의 법인카드 탭을 아마란스 '신용카드(청구)' 로 교체한다.
 *
 * 사용:
 *   node scripts/card-billing-monthly.mjs                 미리보기(쓰기 없음)
 *   node scripts/card-billing-monthly.mjs --apply         은행 대조를 통과하면 실제 교체
 *   옵션: --ignore-date (26일 전이라도 미리보기) · --force-gate (대조 미통과여도 교체, 사람이 확인한 뒤에만)
 *         --json-out <파일> (결과 JSON 저장)
 *         --sim-month YYYY-MM --sim-tab <백업.json> (검증용: 이미 교체한 달을 교체 전 백업으로 다시 돌려
 *           지금 탭의 청구 행과 키·금액이 같은지 본다. 쓰기 없음)
 *   마지막 줄에 `RESULT_JSON {...}` 을 찍는다 — 예약 작업이 이걸 읽어 알림을 보낸다.
 *   status: wait(아직 때 아님) · hold(대조 미통과, 사람 확인 필요) · preview · done · error
 *
 * 왜 (2026-12-04~08): 클로브 승인은 은행 결제와 매달 어긋났고, 아마란스 청구(ACB4030)는 원단위로 맞았다.
 *   3~10월을 손으로 교체했고(Downloads 백업 2개), 이 스크립트가 그 규칙을 매달 반복한다.
 *   규칙의 근거·실측은 메모리 amaranth-card-auto-path 와 2026-12 커밋 로그.
 *
 * 대상 월 = 확정 기준일(confirmedThrough) 다음 달. 그 다음 달 26일(KST) 이후에만 돈다 —
 *   결제일이 국민·신한·롯데 14~15일, 비씨 23일이라 26일이면 그 달 사용분 청구가 다 나와 있다.
 *   2달 늦게 청구되는 건 SMS 수수료·소액 환불뿐(월 수백~수만 원) → 다음 달 실행 때 '보충' 으로 넣는다.
 *
 * 은행 대조(통과해야 교체): 카드사별 **2026-04 결제월부터 누적** (청구+수수료 − 은행 카드대금)이
 *   max(200만, 누적 은행의 0.3%) 이내. 월별로 보면 신한·롯데는 선결제·분할납부 시차로 ±수백만 출렁이지만
 *   누적은 맞아 들어간다(2026-12 기준 신한 +97만 · 롯데 −57만 · 국민·비씨 0). 그 달 차이는 참고로 보고.
 *   은행 = cf_data(mid_cat '법인카드 대금', status '실제 지출'), 결제월 창 = 전월 26일~당월 25일(비씨 29일).
 *   ⚠ 신한 차량할부 600,790 은 적요가 '신한카드' 로 찍힌 달도 있어 **금액으로** 뺀다. 할부가 끝나거나
 *     금액이 바뀌면 대조가 그만큼 어긋나 hold 가 된다 — 그때 이 상수를 고칠 것.
 *
 * 교체 규칙(시험본과 동일):
 *   · 국민 이중등재(7823/0814 같은 거래) 제거: (카드사, 승인번호, 사용일, 청구액, 결제일) 중복 1건으로.
 *   · 같은 달 승인+취소 짝(금액 반대·가맹점 유사·31일 이내)은 상쇄.
 *   · 수수료는 행 금액에 합산. 수수료만 있는 행(연회비)은 '지급수수료' 행으로 따로.
 *   · 탭 행과 매칭 5단계(같은날·같은금액 → … → ±7일·가맹점 유사) — 계정과목·별칭은 탭 값을 옮긴다.
 *   · 월말 경계: 청구 M월 말일 행 ↔ 탭 M+1월 1~2일 클로브 행(해외 현지일 차이) → 그 클로브 행도 교체.
 *   · 청구에 카드 자체가 없는 탭 행은 지우지 않는다(아마란스 미등록 카드 — 신한 4799 실례).
 *   · 새 행 계정: 기존 탭 선례가 뚜렷한 가맹점만(고속도로·항공→여비교통비, 문자알림→지급수수료, 우체국→운반비), 나머지 미분류.
 *   · 새 행 별칭: scripts/card-alias-map.json (하이패스 7511 = M01).
 *
 * 쓰기 순서(--apply): 백업 파일 → billingMeta.addReplaced(지울 클로브 id) → 교체(removeIds+rows)
 *   → billingMeta.confirmedThrough=M월 말일 → 재조회 합계 확인. 되돌리기는 card-billing-rollback.mjs.
 *
 * ⚠ 아마란스는 로컬 MCP 패키지의 client.js 를 쓴다(비공식·로컬 패치). 패키지를 업데이트하면 경로/동작이
 *   바뀔 수 있다 → 실패하면 status:error 로 알린다. 그룹웨어 비밀번호는 이 PC 에만 있다(Edge 에 두지 말 것).
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
const APPLY = args.includes('--apply'), IGNORE_DATE = args.includes('--ignore-date'), FORCE_GATE = args.includes('--force-gate');
const JSON_OUT = opt('--json-out');
const SIM = opt('--sim-month'), SIM_TAB = opt('--sim-tab');
if (SIM && (!/^\d{4}-\d{2}$/.test(SIM) || !SIM_TAB || APPLY)) { console.error('--sim-month YYYY-MM 는 --sim-tab <백업.json> 과 함께, --apply 없이'); process.exit(2); }

const EDGE_CARD = 'https://invcrngnxzvmkgzxixvh.supabase.co/functions/v1/card-ingest';
const EDGE_CF   = 'https://invcrngnxzvmkgzxixvh.supabase.co/functions/v1/cf-clobe-ingest';
const PK = 'sb_publishable_tHnMnc-2W0dTu3ACNUSlGw_7jxxK-75';   // 공개 키(index.html 과 동일), 인증은 secret
const SECRET = readFileSync('C:/Users/RAWGA/AppData/Local/rawga/bank-sync.secret', 'utf8').trim();
const A10_SRC = 'C:/Users/RAWGA/AppData/Local/amaranth10-mcp-local/node_modules/amaranth10-mcp/src/';
const BACKUP_DIR = 'C:/Users/RAWGA/Downloads/카드청구교체_백업';
const ALIAS = JSON.parse(readFileSync(new URL('./card-alias-map.json', import.meta.url), 'utf8')).map || {};
const GATE_FROM_PM = '202604';               // 아마란스에 롯데·신한 일부 카드가 3월 사용분부터 등록됨
const SHINHAN_INSTALLMENT = 600790;          // 신한 차량할부(카드대금 아님)
const NEW_ACCT = [[/고속도로|도로공사|경기남부도로/, '여비교통비'], [/휴대폰메시지|SMS|카드사용알림/, '지급수수료'], [/우체국|우정사업본부/, '운반비'], [/항공/, '여비교통비']];

const won = n => Math.round(n).toLocaleString('ko-KR');
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const monthEnd = ym => { const [y, m] = ym.split('-').map(Number); return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
const nextMonth = ym => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const prevMonth = ym => { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
const todayKST = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const ymd = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

const result = { status: 'error', month: '', messages: [] };
const say = (...a) => console.log(...a);
function finish() {
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(result, null, 1));
  console.log('RESULT_JSON ' + JSON.stringify(result));
  process.exitCode = result.status === 'error' ? 2 : result.status === 'hold' ? 1 : 0;
}

async function call(ep, body) {
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await fetch(ep, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: PK, Authorization: `Bearer ${PK}` },
        body: JSON.stringify({ secret: SECRET, ...body }) });
      const j = await r.json();
      if (!r.ok || j.ok === false) throw new Error(`HTTP ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
      return j;
    } catch (e) { if (i === 3) throw e; await new Promise(s => setTimeout(s, 800 * i)); }
  }
}
/* inspect 는 500건에서 자른다 → 반달 단위로 읽고 잘리면 중단 */
async function inspectRange(ep, from, to) {
  const out = [];
  for (let s = from; s <= to; s = addDays(s, 10)) {
    const e = addDays(s, 9) < to ? addDays(s, 9) : to;
    const r = await call(ep, { inspect: { from: s, to: e } });
    if (r.matched >= 500) throw new Error(`inspect 절단 ${s}~${e} (${r.matched}건)`);
    out.push(...r.rows);
  }
  return out;
}

/* ── 카드번호·가맹점 도우미 (시험본과 동일) ── */
const issD = n => /^(4902|5525|9410)/.test(n) ? '신한' : /^(5566|3792)/.test(n) ? '롯데' : /^4140/.test(n) ? '비씨' : /^\*/.test(n) ? '국민' : '?';
const tailD = n => { const s = String(n); return (s.includes('*') ? s.slice(s.lastIndexOf('*') + 1) : s).replace(/\D/g, ''); };
const norm = s => String(s || '').replace(/\(주\)|주식회사|㈜|\s|[^\p{L}\p{N}]/gu, '').toUpperCase();
const simMerchant = (a, b) => { a = norm(a); b = norm(b); if (!a || !b) return false; const n = Math.min(4, a.length, b.length); return a.slice(0, n) === b.slice(0, n) || a.includes(b.slice(0, 4)) || b.includes(a.slice(0, 4)); };
const dayDiff = (a, b) => Math.abs((Date.parse(a) - Date.parse(b)) / 864e5);
const cardOk = (a, d) => a.iss === d.iss && [...a.last4s].some(l => l.endsWith(d.tail) || d.tail.endsWith(l));
const issOfBank = d => /할부/.test(d) ? null : /신한/.test(d) ? '신한' : /롯데/.test(d) ? '롯데' : /KB|ＫＢ|국민/.test(d) ? '국민' : /BC|비씨/.test(d) ? '비씨' : null;
const payMonthOfBank = (date, iss) => { let [y, mo, dd] = date.split('-').map(Number); if (dd >= (iss === '비씨' ? 29 : 26)) { mo++; if (mo > 12) { mo = 1; y++; } } return `${y}${String(mo).padStart(2, '0')}`; };

try {
  /* ── 1) 대상 월 ── */
  const meta = await call(EDGE_CARD, { billingMeta: { list: true } });
  const CT = SIM ? monthEnd(prevMonth(SIM)) : meta.after.confirmedThrough;
  if (!CT) throw new Error('확정 기준일이 없습니다 — 첫 교체는 수동으로(2026-12 방식) 할 것');
  const M = nextMonth(CT.slice(0, 7));
  const M1 = nextMonth(M);
  const MEND = monthEnd(M);
  if (CT !== monthEnd(CT.slice(0, 7))) throw new Error(`확정 기준일 ${CT} 가 월말이 아닙니다`);
  result.month = M;
  const ready = `${M1}-26`;
  if (todayKST < ready && !IGNORE_DATE && !SIM) {
    result.status = 'wait';
    result.messages.push(`${M} 사용분은 ${ready} 이후에 교체합니다 (확정 기준일 ${CT})`);
    say(result.messages[0]); finish();
  } else {
    say(`대상 ${M} (확정 기준일 ${CT}) · 오늘 ${todayKST}${todayKST < ready ? ' — 26일 전, 미리보기 전용' : ''}`);
    if (SIM) say(`[시뮬레이션] ${M} 를 백업 ${SIM_TAB} 기준으로 재현 — 쓰기 없음`);
    if (todayKST < ready && APPLY) throw new Error(`${ready} 전에는 --apply 불가 (--ignore-date 는 미리보기 전용)`);

    /* ── 2) 아마란스 청구 ── */
    const { Groupware, request } = await import(pathToFileURL(A10_SRC + 'client.js'));
    const gw = new Groupware();
    const raw = await gw.call((s, f) => request(s, '/financial/acb4030/selectACB4030Grid', {
      dateFg: '1', dateFrom: '20260301', dateTo: todayKST.replace(/-/g, ''), cardNbs: '', isuDt: '', isuSq: 0, appFg: '0', trText: '',
      matchFg: '0', showSungin: '0', vPCoCd: '1000', coCd: '1000' }, { fetch: f, headers: { 'menu-code': 'ACB4030' } }));
    const rawArr = Array.isArray(raw) ? raw : (raw?.list || raw?.data || []);
    if (!rawArr.length) throw new Error('아마란스 청구 조회 결과가 비었습니다');
    const grp = new Map();
    for (const r of rawArr) {
      const iss = String(r.bankNm || '').replace(/카드.*/, '');
      const last4 = String(r.cardNb || '').split('@')[0].replace(/\D/g, '').slice(-4);   // ⚠ cardNb 원문은 저장·출력 금지(롯데 비마스킹)
      const k = [iss, r.sunginNb, r.issDt, r.payAm, r.payDt].join('|');
      if (grp.has(k)) { grp.get(k).last4s.add(last4); continue; }
      grp.set(k, { iss, last4s: new Set([last4]), date: ymd(String(r.issDt)), amt: Number(r.payAm) || 0, fee: Number(r.fee) || 0,
        merchant: String(r.chainName || ''), sungin: String(r.sunginNb || ''), payDt: ymd(String(r.payDt)), used: false });
    }
    const BILL = [...grp.values()];
    say(`청구 ${rawArr.length}행 → 국민 이중등재 제거 ${BILL.length}건`);

    /* ── 3) 은행 대조 ── */
    const cf = await inspectRange(EDGE_CF, '2026-03-26', todayKST);
    const bank = cf.filter(x => x.mid_cat === '법인카드 대금' && x.status === '실제 지출')
      .map(x => ({ iss: issOfBank(x.desc), date: x.date, a: Number(x.out) || 0 }))
      .filter(x => x.iss && !(x.iss === '신한' && x.a === SHINHAN_INSTALLMENT));
    const PMEND = M1.replace('-', '');
    const gate = {};
    for (const i of ['국민', '비씨', '롯데', '신한']) gate[i] = { bill: 0, bank: 0, billM: 0, bankM: 0 };
    for (const b of BILL) { const pm = b.payDt.slice(0, 7).replace('-', ''); if (pm < GATE_FROM_PM || pm > PMEND || !gate[b.iss]) continue;
      gate[b.iss].bill += b.amt + b.fee; if (pm === PMEND) gate[b.iss].billM += b.amt + b.fee; }
    for (const x of bank) { const pm = payMonthOfBank(x.date, x.iss); if (pm < GATE_FROM_PM || pm > PMEND) continue;
      gate[x.iss].bank += x.a; if (pm === PMEND) gate[x.iss].bankM += x.a; }
    let gatePass = true;
    result.gate = {};
    for (const [i, g] of Object.entries(gate)) {
      const cum = g.bill - g.bank, tol = Math.max(2e6, g.bank * 0.003), ok = Math.abs(cum) <= tol;
      if (!ok) gatePass = false;
      result.gate[i] = { ok, cumDiff: cum, tol: Math.round(tol), monthDiff: g.billM - g.bankM, monthBill: g.billM, monthBank: g.bankM };
      say(`  은행대조 ${i} 누적(${GATE_FROM_PM}~${PMEND}) 차 ${cum >= 0 ? '+' : ''}${won(cum)} (허용 ${won(tol)}) ${ok ? '통과' : '❌'} · ${PMEND.slice(4)}월 결제분 청구 ${won(g.billM)} vs 은행 ${won(g.bankM)}`);
    }

    /* ── 4) 탭 현재 상태 (M-1월 1일 ~ M+1월 2일) ── */
    const TAB = SIM
      ? (b => (Array.isArray(b) ? b : b.rows)).call(null, JSON.parse(readFileSync(SIM_TAB, 'utf8'))).filter(r => r.use_date >= `${prevMonth(M)}-01` && r.use_date <= `${M1}-02`)
      : await inspectRange(EDGE_CARD, `${prevMonth(M)}-01`, `${M1}-02`);
    const isA10 = r => String(r.approval_id).startsWith('A10B:');
    const keyBase = id => id.replace(/#\d+$/, '');
    const D = TAB.filter(r => !isA10(r) && r.use_date >= `${M}-01` && r.use_date <= MEND)
      .map(r => ({ ...r, iss: issD(r.card_no), tail: tailD(r.card_no), amt: Number(r.billing_amount) || 0, used: false }));
    const NEXT = TAB.filter(r => !isA10(r) && r.use_date > MEND && r.use_date <= `${M1}-02`)
      .map(r => ({ ...r, iss: issD(r.card_no), tail: tailD(r.card_no), amt: Number(r.billing_amount) || 0 }));
    const already = TAB.filter(r => isA10(r) && r.use_date >= `${M}-01` && r.use_date <= MEND);
    if (already.length && !SIM) throw new Error(`${M} 에 이미 청구 행 ${already.length}건이 있습니다 — 확정 기준일과 탭이 어긋남, 사람이 확인할 것`);

    /* 키는 결정적으로: 정렬 후 (카드사, 승인번호, 사용일) + 충돌 #n */
    const keyOrder = (a, b) => [a.iss, a.sungin, a.date, a.amt, a.payDt].join('|').localeCompare([b.iss, b.sungin, b.date, b.amt, b.payDt].join('|'));
    /* 이미 탭에 있는 청구 키(직전 달)는 번호를 이어서 매긴다 — 승인번호 없는 행(x)은 같은 날 여러 건이라 #n 충돌 */
    const PREV_A10 = SIM ? (await inspectRange(EDGE_CARD, `${prevMonth(M)}-01`, CT)).filter(isA10) : TAB.filter(r => isA10(r) && r.use_date <= CT);
    const uniq = new Map();
    for (const r of PREV_A10) { const b = keyBase(r.approval_id), n = Number((r.approval_id.match(/#(\d+)$/) || [, 1])[1]); uniq.set(b, Math.max(uniq.get(b) || 0, n)); }
    const newId = a => { const id = `A10B:${a.iss}:${a.sungin || 'x'}:${a.date}`; const n = (uniq.get(id) || 0) + 1; uniq.set(id, n); return n > 1 ? `${id}#${n}` : id; };

    /* ── 5) M월 교체안 ── */
    let A = BILL.filter(b => b.date >= `${M}-01` && b.date <= MEND).sort(keyOrder);
    if (!A.length) { result.status = 'wait'; result.messages.push(`${M} 사용분 청구가 아직 아마란스에 없습니다`); say(result.messages[0]); throw { soft: true }; }
    for (const n of A.filter(x => x.amt < 0)) {
      if (n.netted) continue;
      const p = A.find(x => !x.netted && x !== n && x.amt === -n.amt && x.iss === n.iss && [...x.last4s].some(l => n.last4s.has(l)) && simMerchant(x.merchant, n.merchant) && dayDiff(x.date, n.date) <= 31);
      if (p) p.netted = n.netted = true;
    }
    A = A.filter(x => !x.netted && (x.amt !== 0 || x.fee));
    for (const a of A) a.id = newId(a);
    for (const a of A) if (a.amt === 0) a.used = true;

    const passes = [
      (a, d) => a.date === d.use_date && a.amt === d.amt,
      (a, d) => a.date === d.use_date && simMerchant(a.merchant, d.merchant) && Math.abs(a.amt - d.amt) <= Math.max(5000, Math.abs(d.amt) * 0.1),
      (a, d) => dayDiff(a.date, d.use_date) <= 3 && a.amt === d.amt,
      (a, d) => dayDiff(a.date, d.use_date) <= 5 && simMerchant(a.merchant, d.merchant) && Math.abs(a.amt - d.amt) <= Math.max(5000, Math.abs(d.amt) * 0.15),
      (a, d) => dayDiff(a.date, d.use_date) <= 7 && simMerchant(a.merchant, d.merchant) && a.amt > 0 && d.amt > 0,
    ];
    const out = [];       // 적재할 행
    const removeIds = []; // 지울 탭 행 _id
    const replacedAdd = [];
    const take = (d) => { removeIds.push(d._id); if (d.approval_id) replacedAdd.push(d.approval_id); };
    const rowOf = (a, from) => ({ use_date: a.date, card_alias: from ? from.card_alias : '', card_no: from ? from.card_no : '',
      merchant: a.merchant, billing_amount: a.amt + a.fee, memo: from ? from.memo : '', approval_id: a.id });
    let matched = 0, changed = 0;
    for (const ok of passes) for (const a of A) {
      if (a.used) continue;
      const d = D.find(d => !d.used && cardOk(a, d) && ok(a, d));
      if (d) { a.used = d.used = true; take(d); out.push(rowOf(a, d)); matched++; if (a.amt !== d.amt) changed++; }
    }
    let boundary = 0;
    for (const a of A.filter(a => !a.used && a.date >= addDays(MEND, -1))) {
      const d = NEXT.find(d => !d.taken && cardOk(a, d) && simMerchant(a.merchant, d.merchant));
      if (d) { d.taken = true; a.used = true; take(d); out.push(rowOf(a, d)); boundary++; }
    }
    const dashCardNo = {};
    for (const r of TAB) dashCardNo[`${issD(r.card_no)}|${tailD(r.card_no)}`] ||= r.card_no;
    for (const k of Object.keys(ALIAS)) dashCardNo[`${issD(k)}|${tailD(k)}`] ||= k;
    const toDashNo = (iss, last4s) => { for (const [k, v] of Object.entries(dashCardNo)) { const [i, t] = k.split('|'); if (i === iss && t && [...last4s].some(l => l.endsWith(t))) return v; } return null; };
    const acctNew = m => (NEW_ACCT.find(([re]) => re.test(m)) || [null, '미분류'])[1];
    const unmapped = [];
    const freshIds = new Set();   // 새로 만든 행(탭에 짝 없음) — 계정은 사람이 지정할 몫
    const newRow = (a, amount, memo, merchant) => {
      freshIds.add(a.id);
      const no = toDashNo(a.iss, a.last4s);
      if (!no || !ALIAS[no]) unmapped.push(`${a.iss} …${[...a.last4s][0]}`);
      return { use_date: a.date, card_alias: (no && ALIAS[no]) || '', card_no: no || '', merchant, billing_amount: amount, memo, approval_id: a.id };
    };
    let added = 0;
    for (const a of A.filter(a => !a.used)) { out.push(newRow(a, a.amt + a.fee, acctNew(a.merchant), a.merchant)); added++; }
    for (const a of A.filter(a => a.amt === 0 && a.fee)) out.push(newRow(a, a.fee, '지급수수료', `${a.merchant} (카드수수료)`));
    const billedCard = d => BILL.some(b => b.iss === d.iss && [...b.last4s].some(l => l.endsWith(d.tail)));
    const keepNoCard = D.filter(d => !d.used && !billedCard(d));
    const gone = D.filter(d => !d.used && billedCard(d));
    for (const d of gone) take(d);

    /* ── 6) 보충: 확정된 달 사용분인데 그 뒤에 청구된 것(SMS·소액 환불 등) ── */
    /*   있음 판정 = 같은 키 바탕 + 같은 금액(수수료 포함)인 탭 청구 행이 남아 있으면 하나씩 소진 — 키 바탕만 보면
         월말 하이패스(x)와 같은 날 SMS 수수료가 '이미 있음' 으로 잘못 빠진다 */
    const pool = PREV_A10.map(r => ({ b: keyBase(r.approval_id), a: Number(r.billing_amount) }));
    const catchup = BILL.filter(b => b.date <= CT && b.date >= `${prevMonth(M)}-01` && b.payDt >= `${M1}-01` && (b.amt !== 0 || b.fee))
      .sort(keyOrder).filter(b => { const i = pool.findIndex(p => p.b === `A10B:${b.iss}:${b.sungin || 'x'}:${b.date}` && p.a === b.amt + b.fee); if (i >= 0) { pool.splice(i, 1); return false; } return true; });
    for (const b of catchup) { b.id = newId(b); out.push(newRow(b, b.amt + b.fee, b.amt === 0 ? '지급수수료' : acctNew(b.merchant), b.amt === 0 ? `${b.merchant} (카드수수료)` : b.merchant)); }

    const sum = l => l.reduce((t, r) => t + (Number(r.billing_amount ?? r.amt) || 0), 0);
    const curSum = D.reduce((t, d) => t + d.amt, 0);
    const outM = out.filter(r => r.use_date >= `${M}-01` && r.use_date <= MEND);
    const dupKeys = out.length - new Set(out.map(r => r.approval_id)).size;
    /* 미분류 = 이번에 새로 생긴 행 중 계정 못 붙인 것(사람이 지정할 몫). 매칭 행은 탭 계정을 그대로 옮기므로 원래 비어 있던 건 따로 센다 */
    const blank = r => r.memo === '미분류' || !r.memo;
    const unclassified = out.filter(r => blank(r) && freshIds.has(r.approval_id)).length;
    const inheritedBlank = out.filter(r => blank(r) && !freshIds.has(r.approval_id)).length;
    Object.assign(result, {
      current: { rows: D.length, sum: curSum },
      after: { rows: outM.length + keepNoCard.length, sum: sum(outM) + keepNoCard.reduce((t, d) => t + d.amt, 0) },
      matched, amountChanged: changed, newRows: added, boundary, catchup: catchup.length,
      keptNoCard: keepNoCard.length, deleted: gone.length, unclassified, inheritedBlank, unmappedCards: [...new Set(unmapped)],
    });
    say(`탭 ${M} ${D.length}건 ${won(curSum)} → 교체 후 ${result.after.rows}건 ${won(result.after.sum)} (차 ${won(result.after.sum - curSum)})`);
    if (catchup.length) say('  보충:', catchup.map(b => `${b.date} ${b.iss} ${b.merchant} ${won(b.amt + b.fee)} (결제 ${b.payDt})`).join(' / '));
    say(`  매칭 ${matched}(금액변경 ${changed}) · 청구에만 ${added} · 경계 ${boundary} · 보충 ${catchup.length} · 미등록카드 유지 ${keepNoCard.length} · 삭제 ${gone.length} · 새 행 미분류 ${unclassified} · (기존부터 계정 빈 행 ${inheritedBlank})`);
    if (gone.length) say('  삭제(청구에 없음):', gone.slice(0, 8).map(d => `${d.use_date} ${d.merchant} ${won(d.amt)}`).join(' / '));
    if (dupKeys) throw new Error(`청구 키 중복 ${dupKeys}건`);
    if (unmapped.length) result.messages.push(`별칭 매핑 없는 카드: ${[...new Set(unmapped)].join(', ')} — card-alias-map.json 에 추가 필요`);

    /* ── 7) 판단 ── */
    if (SIM) {
      const live = (await inspectRange(EDGE_CARD, `${M}-01`, MEND)).filter(isA10);
      const liveBy = new Map(live.map(r => [r.approval_id, r]));
      const simM = out.filter(r => r.use_date >= `${M}-01` && r.use_date <= MEND);
      const simBy = new Map(simM.map(r => [r.approval_id, r]));
      const onlySim = simM.filter(r => !liveBy.has(r.approval_id)), onlyLive = live.filter(r => !simBy.has(r.approval_id));
      const amtDiff = simM.filter(r => liveBy.has(r.approval_id) && liveBy.get(r.approval_id).billing_amount !== r.billing_amount);
      const aliasDiff = simM.filter(r => liveBy.has(r.approval_id) && liveBy.get(r.approval_id).card_alias !== r.card_alias);
      result.status = 'sim';
      result.sim = { simRows: simM.length, simSum: sum(simM), liveRows: live.length, liveSum: sum(live), onlySim: onlySim.length, onlyLive: onlyLive.length, amtDiff: amtDiff.length, aliasDiff: aliasDiff.length };
      say('  [시뮬레이션 대조]', JSON.stringify(result.sim));
      for (const r of [...onlySim.map(r => ['시뮬만', r]), ...onlyLive.map(r => ['탭만', r]), ...amtDiff.map(r => ['금액', r]), ...aliasDiff.map(r => ['별칭', r])].slice(0, 12))
        say('   ', r[0], r[1].use_date, r[1].merchant, won(r[1].billing_amount), r[1].card_alias, r[0] === '별칭' ? '탭=' + liveBy.get(r[1].approval_id).card_alias : '');
    } else if (!gatePass && !FORCE_GATE) {
      result.status = 'hold';
      result.messages.push('은행 대조 미통과 — 교체하지 않았습니다. 확인 후 --apply --force-gate 로 실행');
    } else if (unmapped.length && APPLY) {
      result.status = 'hold';
      result.messages.push('별칭 없는 카드가 있어 교체하지 않았습니다(집계표에서 빠짐)');
    } else if (!APPLY) {
      const d = await call(EDGE_CARD, { removeIds, rows: out, dryRun: true });
      result.status = 'preview';
      result.dryRun = { removed: d.removed, added: d.added, skipped: d.skipped, blocked: d.blocked };
      say('  dryRun', JSON.stringify(result.dryRun));
      if (d.removed !== removeIds.length || d.added !== out.length) result.messages.push(`dryRun 이 계획과 다름: 삭제 ${d.removed}/${removeIds.length} · 추가 ${d.added}/${out.length}`);
    } else {
      /* ── 8) 실행 ── */
      mkdirSync(BACKUP_DIR, { recursive: true });
      const bk = `${BACKUP_DIR}/카드_청구교체_백업_${M}_교체전_${todayKST.replace(/-/g, '')}.json`;
      writeFileSync(bk, JSON.stringify({ rows: TAB, takenAt: new Date().toISOString(), month: M }));
      result.backup = bk;
      const d = await call(EDGE_CARD, { removeIds, rows: out, dryRun: true });
      if (d.removed !== removeIds.length || d.added !== out.length) throw new Error(`dryRun 이 계획과 다름: 삭제 ${d.removed}/${removeIds.length} · 추가 ${d.added}/${out.length} — 중단`);
      if (replacedAdd.length) await call(EDGE_CARD, { billingMeta: { addReplaced: replacedAdd } });
      const res = await call(EDGE_CARD, { removeIds, rows: out });
      if (res.removed !== removeIds.length || res.added !== out.length) throw new Error(`교체 결과가 계획과 다름: 삭제 ${res.removed}/${removeIds.length} · 추가 ${res.added}/${out.length} (백업 ${bk})`);
      await call(EDGE_CARD, { billingMeta: { confirmedThrough: MEND } });
      const after = await inspectRange(EDGE_CARD, `${M}-01`, MEND);
      const got = after.reduce((t, r) => t + (Number(r.billing_amount) || 0), 0);
      if (got !== result.after.sum) result.messages.push(`⚠ 교체 후 재조회 합계 ${won(got)} ≠ 예상 ${won(result.after.sum)}`);
      result.status = 'done';
      say(`교체 완료 — 삭제 ${res.removed} · 추가 ${res.added} · 확정 기준일 ${MEND} · 백업 ${bk}`);
    }
    finish();
  }
} catch (e) {
  if (e && e.soft) finish();
  else { result.status = 'error'; result.messages.push(String(e?.message || e)); console.error('오류:', e?.message || e); finish(); }
}
