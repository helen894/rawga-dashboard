#!/usr/bin/env node
/**
 * loan-clobe-sync — 클로브 대출 정보 → 대출 탭(cat_data.loan_data) 갱신
 *
 * 사용:
 *   node scripts/loan-clobe-sync.mjs <loan-accounts.json> <loan-statements.json> [--apply] [--json]
 *
 *   <loan-accounts.json>   클로브 MCP `get_loan_accounts` 응답 그대로
 *   <loan-statements.json> 클로브 MCP `search_loan_interest_statements` 응답 그대로 (최근 60일)
 *   기본은 **dry-run**. 실제 저장은 --apply 를 붙일 때만.
 *
 * 설계 근거는 docs/loan-auto-update-design.md. 여기엔 그중 코드가 지켜야 할 것만 적는다.
 *
 * ★ 금리·월이자는 계좌상세가 아니라 **이자계산서**에서 가져온다.
 *   2026-11 실측: 국민 7409/7722/7735 는 계좌상세의 interestRate 가 실제보다 0.44%p 높다.
 *   7735 → 190,000,000 × 4.17% × 31 ÷ 365 = 672,912 = 실제 출금(원 단위 일치).
 *   계좌상세의 4.61% 로 계산하면 743,900 이 나와 틀린다. 계좌상세 금리는 **쓰지 않는다.**
 *
 * ★ 중진공 4건 보호 — clobeId 가 없고 계좌 뒷4자리도 안 맞는 행은 건너뛴다.
 *   중진공은 은행이 아니라 클로브에 아예 없으므로 영원히 매칭되지 않는다.
 *   별도 예외 목록을 두지 않는 이유: 목록은 관리가 안 되고, 새 비은행 차입이 생겨도 자동 보호된다.
 *
 * ⚠ 매칭키로 balance+rate 를 쓰면 안 된다(기존 loan-ingest 의 기본 match 가 그것이다).
 *   우리가 바꾸려는 값이 바로 그 둘이라, 한 번 갱신하면 다음 실행에서 그 행을 못 찾는다.
 *   그래서 1순위 clobeId, 2순위 (은행코드 + 계좌 뒷4자리) 로 맞추고 clobeId 를 심는다.
 *   뒷 3자리로는 충돌한 전례가 있다(기업 4021/1021) — 반드시 4자리 + 은행코드.
 *
 * ⚠ 이자계산서의 최신 1건을 그냥 쓰면 안 된다. 2026-11-20 국민 8927 계산서는
 *   interestAmount 가 **0** 이다(추가실행 기록으로 보인다). 그대로 쓰면 월이자가 0 이 된다.
 *   → 금리는 최신 계산서, 월이자는 **최신 '0 이 아닌'** 계산서에서 각각 뽑는다.
 */
import { readFileSync } from 'node:fs';
import { buildDrawdowns, explainBalanceDelta } from './loan-drawdown.mjs';

const args = process.argv.slice(2);
const files = args.filter(a => !a.startsWith('--'));
const APPLY = args.includes('--apply');
const AS_JSON = args.includes('--json');
/* Edge 까지 다녀오되 저장은 안 한다 — 로컬 판정과 Edge 판정이 같은지 보는 용도.
   첫 적용처럼 되돌리기 번거로운 실행 전에 한 번 거치면, 매칭이 어긋났을 때 쓰기 전에 걸린다. */
const EDGE_DRY = args.includes('--edge-dry');
/* 첫 실행은 clobeId 를 심느라 전 행이 바뀌어 임계를 넘는 게 정상이다.
   상수를 고치는 대신 그때만 플래그로 넘긴다 — 고친 상수는 되돌리는 걸 잊는다. */
const MAX_CHANGED_ARG = (() => {
  const a = args.find(x => x.startsWith('--max-changed='));
  const n = a ? parseInt(a.split('=')[1], 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
})();
if (files.length < 2) {
  console.error('사용법: node scripts/loan-clobe-sync.mjs <loan-accounts.json> <loan-statements.json> [loan-drawdowns.json] [--edge-dry|--apply] [--max-changed=N]');
  process.exit(1);
}

/* 3번째 파일(선택) = get_loan_transactions 응답. 기성(분할) 인출 이력.
   없으면 잔액 변동을 설명할 근거가 없어 종전대로 임계에 걸린다 — 없다고 틀리진 않고, 더 자주 멈출 뿐이다. */
const drawMap = files[2] ? buildDrawdowns(JSON.parse(readFileSync(files[2], 'utf8'))) : new Map();

const EDGE = 'https://invcrngnxzvmkgzxixvh.supabase.co/functions/v1/loan-ingest';
const SECRET_FILE = 'C:/Users/RAWGA/AppData/Local/rawga/bank-sync.secret';
/* index.html 에 이미 박혀 배포되는 공개 publishable 키. 실제 권한은 함수 안에서 BANK_SYNC_SECRET 으로 본다. */
const SUPA_PUBLISHABLE_KEY = 'sb_publishable_tHnMnc-2W0dTu3ACNUSlGw_7jxxK-75';

/* ── 가드 임계 ─────────────────────────────────────────────
   조용히 틀린 값을 덮어쓰는 것보다 멈추는 편이 낫다. card-billing-monthly 의 은행대조 게이트와 같은 사상. */
const BAL_JUMP_PCT   = 0.20;  // 잔액이 이보다 크게 움직이면 그 행을 보류
const MAX_CHANGED_DEFAULT = 3;  // 한 실행에서 이보다 많이 바뀌면 전부 보류
const STMT_MAX_AGE_D = 60;    // 이보다 오래된 계산서면 rate·intAmount 를 건드리지 않는다

const BANK_BY_CODE = { '003': '기업은행', '004': '국민은행', '088': '신한은행', '081': '하나은행', '020': '우리은행' };

const won  = n => Math.round(Number(n) || 0).toLocaleString('ko-KR');
const num  = v => { if (v === '' || v == null) return 0; const n = parseFloat(String(v).replace(/[^0-9.\-]/g, '')); return isNaN(n) ? 0 : n; };
const todayKST = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400e3);

/* 계좌 뒷4자리 — 마스킹·하이픈을 걷어내고 끝의 숫자 4개만.
   "810116-04-597409" → 7409 / "**********7409" → 7409 / "487-060219-32-00033" → 0033 */
const tail4 = s => { const d = String(s ?? '').replace(/\D/g, ''); return d.length >= 4 ? d.slice(-4) : null; };

const accounts   = JSON.parse(readFileSync(files[0], 'utf8')).items ?? [];
const statements = JSON.parse(readFileSync(files[1], 'utf8')).items ?? [];
if (!accounts.length) { console.error('대출 계좌가 0건입니다 — 입력 파일을 확인하세요'); process.exit(1); }

/* ── 이자계산서 → 계좌별 금리·월이자 ───────────────────── */
const stmtByAcct = new Map();
for (const s of statements) {
  const id = s.bankAccountId;
  if (!stmtByAcct.has(id)) stmtByAcct.set(id, []);
  stmtByAcct.get(id).push(s);
}
const rateInfo = new Map();
for (const [id, list] of stmtByAcct) {
  list.sort((a, b) => (a.transactionDate < b.transactionDate ? 1 : -1));   // 최신순
  const latest  = list[0];
  const paid    = list.find(s => num(s.detail?.interestAmount) > 0);       // 0 인 계산서는 월이자 산출에서 제외
  rateInfo.set(id, {
    rate:       num(latest.lines?.[0]?.interestRate) || null,
    rateDate:   latest.transactionDate,
    intAmount:  paid ? Math.round(num(paid.detail.interestAmount)) : null,
    intDate:    paid ? paid.transactionDate : null,
    zeroLatest: num(latest.detail?.interestAmount) === 0,
  });
}

/* ── 현재 대출 탭 읽기 ─────────────────────────────────── */
const secret = readFileSync(SECRET_FILE, 'utf8').trim();
const callEdge = async (body) => {
  const r = await fetch(EDGE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPA_PUBLISHABLE_KEY, Authorization: `Bearer ${SUPA_PUBLISHABLE_KEY}` },
    body: JSON.stringify({ secret, ...body }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(`loan-ingest ${r.status}: ${j.error ?? 'unknown'}`);
  return j;
};
const cur = (await callEdge({ inspect: true })).rows ?? [];
if (!cur.length) { console.error('대출 탭이 비어 있어 중단합니다'); process.exit(1); }

/* ── 매칭: 1순위 clobeId, 2순위 (은행코드 + 뒷4자리) ───── */
const usedRows = new Set();
const pairs = [], newLoans = [];
for (const a of accounts) {
  const bankName = BANK_BY_CODE[a.bankCode] ?? a.bankCode;
  let row = cur.find(r => r.clobeId && Number(r.clobeId) === a.bankAccountId);
  let how = 'clobeId';
  if (!row) {
    const t = tail4(a.accountNumber);
    const hits = cur.filter(r => !usedRows.has(r) && tail4(r.account) === t && String(r.bank ?? '').includes(bankName.slice(0, 2)));
    if (hits.length === 1) { row = hits[0]; how = '뒷4자리'; }
    else if (hits.length > 1) { newLoans.push({ a, bankName, note: `뒷4자리 ${t} 가 ${hits.length}건과 맞아 모호` }); continue; }
  }
  if (!row) { newLoans.push({ a, bankName, note: '탭에 없음 — 신규' }); continue; }
  usedRows.add(row);
  pairs.push({ row, a, bankName, how });
}
/* clobeId 가 심겨 있는데 클로브에서 사라진 행 = 상환 완료 의심 (중진공은 clobeId 가 없어 여기 안 걸린다) */
const gone = cur.filter(r => r.clobeId && !accounts.some(a => a.bankAccountId === Number(r.clobeId)));
const skipped = cur.filter(r => !usedRows.has(r) && !r.clobeId);

/* ── diff 계산 ─────────────────────────────────────────── */
const today = todayKST();
const changes = [], held = [];
for (const { row, a, bankName, how } of pairs) {
  const ri = rateInfo.get(a.bankAccountId);
  const stale = !ri || !ri.intDate || daysBetween(ri.intDate, today) > STMT_MAX_AGE_D;
  const set = {};

  if (!row.clobeId) set.clobeId = a.bankAccountId;
  if (Math.round(num(row.balance))   !== Math.round(num(a.balance)))   set.balance   = a.balance;
  /* ★ 클로브의 principal 은 **약정 한도**다(KB 화면의 '대출금액').
     탭의 principal(=당초대출금, 인출 누계)과 다른 개념이라 칸을 나눈다.
     섮으면 기성 대출의 미인출액을 못 뽑는다. */
  if (Math.round(num(row.limit))     !== Math.round(num(a.principal))) set.limit     = a.principal;
  if (String(row.startDate ?? '')    !== String(a.startDate ?? ''))    set.startDate = a.startDate;
  if (String(row.dueDate ?? '')      !== String(a.endDate ?? ''))      set.dueDate   = a.endDate;
  /* ★ 금리·월이자는 계산서에서만. 계산서가 낡았으면 아예 안 건드린다. */
  if (!stale) {
    if (ri.rate      != null && Math.abs(num(row.rate) - ri.rate) > 0.0001)                set.rate      = ri.rate;
    if (ri.intAmount != null && Math.round(num(row.intAmount)) !== ri.intAmount)           set.intAmount = ri.intAmount;
  }

  if (!Object.keys(set).length) continue;

  /* 가드 ② 잔액이 크게 움직이면 보류 — 추가실행인지 오류인지 기계는 모른다.
     ★ 단, 기성(분할) 인출로 **정확히** 설명되면 통과시킨다. 8927 은 공사 기성이 들어올 때마다
       잔액이 뛰어(9/14 +50%, 11/20 +22%) 임계에 매번 걸린다. 늘 울리는 경보는 아무도 안 본다.
       설명되지 않는 변동만 남겨야 보류가 신호가 된다. */
  const oldBal = num(row.balance), newBal = num(a.balance);
  const jump = oldBal ? Math.abs(newBal - oldBal) / oldBal : 0;
  const draw = explainBalanceDelta(drawMap.get(a.bankAccountId) || [], newBal - oldBal);
  const entry = { bank: row.bank, account: row.account, product: row.product, how, set, oldBal, newBal, jump, stale, zeroLatest: ri?.zeroLatest ?? false, draw, row };
  if (jump >= BAL_JUMP_PCT && !draw.explained) {
    entry.reason = `잔액 ${(jump * 100).toFixed(1)}% 변동 (임계 ${BAL_JUMP_PCT * 100}%)`;
    held.push(entry);
  } else changes.push(entry);
}

/* 가드 ③ 한 번에 너무 많이 바뀌면 전부 보류 */
const MAX_CHANGED = MAX_CHANGED_ARG ?? MAX_CHANGED_DEFAULT;
let blockedAll = false;
if (changes.length > MAX_CHANGED) { blockedAll = true; held.push(...changes.splice(0)); }

/* ── 출력 ──────────────────────────────────────────────── */
/* ⚠ process.exit() 로 끝내면 fetch 의 keep-alive 핸들이 닫히는 중에 프로세스가 죽어
   윈도우에서 libuv assertion(UV_HANDLE_CLOSING)이 뜬다. 분기로 끝내고 자연 종료시킨다. */
if (AS_JSON) {
  console.log(JSON.stringify({ changes, held, newLoans, gone, skipped: skipped.map(r => r.account), blockedAll }, null, 2));
} else {
  const FIELD_LABEL = { balance: '잔액', limit: '한도', principal: '원금', rate: '금리', intAmount: '월이자', dueDate: '만기일', startDate: '실행일', clobeId: 'clobeId' };
  const fmt = (k, v) => (k === 'rate' ? `${v}%` : (k === 'balance' || k === 'limit' || k === 'principal' || k === 'intAmount') ? won(v) : String(v));

  console.log(`\n=== 대출 탭 자동 갱신 ${APPLY ? '[실행]' : '[DRY-RUN — 저장하지 않음]'} · ${today} ===`);
  console.log(`클로브 은행 대출 ${accounts.length}건 · 대출 탭 ${cur.length}건 · 매칭 ${pairs.length}건`);

  const show = (title, list) => {
    if (!list.length) return;
    console.log(`\n── ${title} (${list.length}건) ──`);
    for (const c of list) {
      console.log(`\n  ${c.bank} ${c.account}  (${c.product})   [매칭: ${c.how}]`);
      if (c.reason) console.log(`    ⏸ 보류 — ${c.reason}`);
      if (c.stale)  console.log(`    ⚠ 60일 내 이자계산서 없음 → 금리·월이자는 건드리지 않음`);
      if (c.zeroLatest) console.log(`    ⚠ 최신 계산서의 이자가 0원 — 월이자는 그 이전 계산서에서 가져옴`);
      /* 기성 인출로 설명된 잔액 증가는 보류하지 않되, 무슨 일이 있었는지는 반드시 보여준다.
         "말없이 통과" 와 "설명하고 통과" 는 다르다. */
      if (c.draw?.explained) {
        console.log(`    ✓ 기성 인출 ${c.draw.used.length}건으로 설명됨 — ${c.draw.used.map(u => `${u.date} ${u.type} ${won(u.amount)}`).join(' + ')}`);
        console.log(`      (은행이 시공업체에 직접 지급 — 통장을 거치지 않아 입출금 내역에는 없음)`);
      }
      for (const [k, v] of Object.entries(c.set)) {
        const before = k === 'clobeId' ? '(없음)' : fmt(k, c.row[k] ?? '(없음)');
        console.log(`    ${(FIELD_LABEL[k] ?? k).padEnd(8)} ${String(before).padStart(15)}  →  ${String(fmt(k, v)).padStart(15)}`);
      }
    }
  };
  show('바꿀 것', changes);
  show('보류 — 사람 확인 필요', held);

  if (newLoans.length) {
    console.log(`\n── 신규 대출 — 자동 추가하지 않음 (${newLoans.length}건) ──`);
    for (const { a, bankName, note } of newLoans) {
      const ri = rateInfo.get(a.bankAccountId);
      console.log(`\n  ${bankName} ${a.accountNumber}  ${a.loanType}   ← ${note}`);
      console.log(`    원금 ${won(a.principal)} · 잔액 ${won(a.balance)} · ${a.startDate} ~ ${a.endDate}`);
      console.log(`    금리 ${ri?.rate ?? '?'}% · 월이자 ${ri?.intAmount != null ? won(ri.intAmount) : '?'} (계산서 ${ri?.intDate ?? '없음'})`);
      console.log(`    → 대출구분·자금용도·상환방식·담보·이자출금일/계좌를 사람이 채워야 예정 파이프가 돈다`);
    }
  }
  if (gone.length)    console.log(`\n── 상환 완료 의심 — 자동 삭제하지 않음 (${gone.length}건) ──\n  ` + gone.map(r => `${r.bank} ${r.account}`).join('\n  '));
  if (skipped.length) console.log(`\n── 건너뜀: clobeId 없고 클로브에도 없음 = 비은행 차입 (${skipped.length}건) ──\n  ` + skipped.map(r => `${r.bank} ${r.account} ${r.product}`).join('\n  '));

  if (blockedAll) console.log(`\n⛔ 변경 행이 ${MAX_CHANGED}건을 넘어 전부 보류했습니다. 목록을 확인하고 임계를 넘길지 판단하세요.`);

  const buildPatch = () => changes.map(c => ({
    match: { clobeId: c.set.clobeId ?? c.row.clobeId, bank: c.bank, account: c.account }, set: c.set }));

  if (!APPLY && !EDGE_DRY) {
    console.log(`\n저장하지 않았습니다. 적용하려면 --apply 를 붙이세요.\n`);
  } else if (!changes.length) {
    console.log(`\n바꿀 것이 없습니다.\n`);
  } else if (EDGE_DRY) {
    const res = await callEdge({ patch: buildPatch(), dryRun: true, maxChanged: MAX_CHANGED });
    console.log(`\n── Edge 모의 실행 (저장 안 함) ──`);
    console.log(`  Edge 가 본 변경 ${res.changedCount}건 / 못 찾음 ${res.notFound?.length ?? 0} / 모호 ${res.ambiguous?.length ?? 0} / 값오류 ${res.invalid?.length ?? 0}`);
    for (const c of res.changed ?? []) console.log(`  · ${String(c.bank).replace(/\n/g, '')} ${c.account} [${c.how}] ${Object.keys(c.diff).join(', ')}`);
    for (const x of res.notFound ?? [])  console.log(`  ✗ 못 찾음: ${JSON.stringify(x.match)} (${x.how})`);
    for (const x of res.ambiguous ?? []) console.log(`  ✗ 모호(${x.count}건): ${JSON.stringify(x.match)}`);
    for (const x of res.invalid ?? [])   console.log(`  ✗ 값오류: ${x.error}`);
    const same = res.changedCount === changes.length;
    console.log(`\n  로컬 ${changes.length}건 vs Edge ${res.changedCount}건 — ${same ? '일치 ✓' : '⚠ 어긋남. 적용하지 말고 원인을 보세요.'}\n`);
  } else {
    const res = await callEdge({ patch: buildPatch(), maxChanged: MAX_CHANGED });
    console.log(`\n저장 완료: ${res.changedCount}건 변경 / 못 찾음 ${res.notFound?.length ?? 0} / 모호 ${res.ambiguous?.length ?? 0} / 값오류 ${res.invalid?.length ?? 0}\n`);
    for (const x of res.invalid ?? []) console.log(`  ✗ 값오류: ${x.error}`);
  }
}
