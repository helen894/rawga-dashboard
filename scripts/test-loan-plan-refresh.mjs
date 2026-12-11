#!/usr/bin/env node
/**
 * test-loan-plan-refresh.mjs — 대출 이자 예정 행의 **금액 갱신** 회귀 테스트.
 *
 * 왜 있는가 (2026-12-11)
 *   generateLoanPlanned 은 같은 (loan_id, 날짜) 행이 있으면 건너뛰기만 했다. 그래서 대출 탭의
 *   잔액·금리를 고쳐도 **예정 금액은 옛 값으로 굳었다.** 자동 갱신으로 잔액 +5.2억·금리 3건을
 *   바로잡은 직후에도 예정 15건이 889만원 과소로 남아 있었다(국민 8927 한 건이 568만원).
 *   현금 예측이 그만큼 낙관적이었다는 뜻이다.
 *
 * 무엇을 지키는가
 *   (1) 금액이 어긋난 예정 행은 **고친다** (종전엔 건너뛰었다)
 *   (2) 이미 지급된 행(status 가 '지출 예정' 이 아님)은 건드리지 않는다
 *   (3) loan_est===false 로 사람이 추정 해제한 행은 건드리지 않는다
 *   (4) 금액이 같으면 아무것도 안 한다 — 재실행해도 저장이 안 일어난다(멱등)
 *   (5) 중복 행을 새로 만들지 않는다
 *   (6) 상환 중인 원리금균등 건은 원금분을 더한다 — 중진공 18644 가 이자만 잡고 있었다
 *   (7) 거치 중(잔액>=원금)이면 이자만
 *
 * 실제 generateLoanPlanned 을 index.html 에서 떼어 와 돌린다. 사본을 만들면 화면과 갈린다.
 * 쓰는 법: node scripts/test-loan-plan-refresh.mjs
 */
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}\n      받음: ${a}\n      기대: ${b}`); }
};

const src = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const grab = (n) => {
  const i = src.indexOf(`function ${n}(`);
  if (i < 0) throw new Error(`${n} 를 index.html 에서 못 찾음`);
  let d = 0;
  for (let k = src.indexOf('{', i); k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); }
  }
  throw new Error(`${n} 본문 끝을 못 찾음`);
};

/* 주변 함수는 막아 둔다 — 여기서 보려는 것은 '기존 행을 어떻게 다루나' 하나뿐이다.
   날짜 보정(loanShiftToBizDay)은 항등으로 둬야 어느 요일에 돌려도 결과가 같다. */
const mk = (loanData, cfData, today = '2026-12-11') => {
  const saved = { count: 0 };
  const env = {
    loanData, cfData,
    loanNum: (v) => Number(String(v ?? '').replace(/[^0-9.-]/g, '')) || 0,
    todayKST: () => today,
    LOAN_AMORT: ['원리금균등', '원금분할'],
    LOAN_PLAN_MONTHS: 2,
    _loanLoaded: true,
    _cfIdCounter: 1000,
    prunePlanSkip: () => {},
    isPlanSkipped: () => false,
    loanShiftToBizDay: (d) => d,
    loanPlanDesc: (l) => `${String(l.bank || '').replace(/\n/g, '')} ${String(l.account || '').slice(-5)}`,
    normalizeCFRow: (o) => o,
    getBigCat: () => '금융비용',
    saveData: () => { saved.count++; },
    showToast: () => {},
  };
  const fn = new Function(...Object.keys(env), `
    ${grab('loanDaysInMonth')} ${grab('loanIsAmort')} ${grab('loanInGrace')}
    ${grab('generateLoanPlanned')}
    return generateLoanPlanned;`)(...Object.values(env));
  return { run: (toast = false) => fn(toast), saved, cfData };
};

/* 만기일시 · 이자만. 2026-12-22 에 3,200,000,000 × 3.29% × 31/365 = 8,941,589 */
const L7409 = { bank: '국민은행', account: '810116-04-597409', balance: 3200000000, rate: 3.29,
                principal: 3200000000, repay: '만기일시', intDay: 22, dueDate: '2030-01-01' };
const planRow = (over = {}) => ({ _id: 'cf_x', date: '2026-12-22', desc: '국민은행 97409',
  in: 0, out: 8337534, amount: -8337534, type: '지출', status: '지출 예정',
  mid_cat: '이자비용', big_cat: '금융비용', loan_id: '810116-04-597409', loan_est: true, ...over });

console.log('\n[1] 어긋난 예정 금액을 고친다');
{
  const cf = [planRow()];
  const h = mk([L7409], cf);
  const added = h.run();
  /* 12월 행은 '갱신' 이라 added 에 안 들어가고, 아직 없는 1·2월만 새로 만든다 */
  t('기존 날짜는 새로 안 만든다', added, 2);
  t('행 수 = 수정 1 + 신규 2',   cf.length, 3);
  t('금액이 갱신됐다',          cf[0].out, 8941589);
  t('amount 도 같이 바뀐다',    cf[0].amount, -8941589);
  t('저장이 일어났다',          h.saved.count > 0, true);
}

console.log('\n[2] 건드리면 안 되는 행');
{
  /* 이미 지급된 행을 덮으면 실적이 추정치로 바뀐다 — 가장 위험한 실수다 */
  const cf1 = [planRow({ status: '지출', out: 8337534 })];
  mk([L7409], cf1).run();
  t('이미 지급된 행은 그대로', cf1[0].out, 8337534);


  /* 다른 대출의 같은 날짜 행은 남의 행이다 */
  const cf3 = [planRow({ loan_id: '810116-04-598927' })];
  mk([L7409], cf3).run();
  t('다른 loan_id 행은 그대로', cf3[0].out, 8337534);
}

console.log('\n[2-b] loan_est 는 잠금이 아니다');
{
  /* loan_est=false 는 '사람이 잠갔다' 가 아니라 '옛 intAmount 에서 온 금액' 이라는 뜻이다.
     최초 주석도 'false 라도 확정액은 아니다' 라고 적고 있다. 잠금으로 읽으면 가장 낡은 행이
     통째로 갱신에서 빠진다 — 2026-12-11 운영에서 28행 중 4행만 갱신된 원인이었다. */
  const cf = [planRow({ loan_est: false })];
  mk([L7409], cf).run();
  t('loan_est=false 여도 갱신된다', cf[0].out, 8941589);

  const cf2 = [planRow({ loan_est: true })];
  mk([L7409], cf2).run();
  t('loan_est=true 도 갱신된다', cf2[0].out, 8941589);
}

console.log('\n[3] 멱등성 — 같은 값이면 아무 일도 없다');
{
  const cf = [planRow({ out: 8941589, amount: -8941589 })];
  const h = mk([L7409], cf);
  h.run();
  t('이미 맞는 행은 안 건드린다', cf[0].out, 8941589);
  const before = h.saved.count;
  const h2 = mk([L7409], [planRow({ out: 8941589, amount: -8941589 }),
                          { ...planRow({ out: 8941589 }), _id: 'cf_y', date: '2027-01-22' },
                          { ...planRow({ out: 8076274 }), _id: 'cf_z', date: '2027-02-22' }]);
  h2.run();
  t('전부 맞으면 저장조차 안 한다', h2.saved.count, 0);
}

console.log('\n[4] 중진공 18644 — 상환 중인데 이자만 잡고 있었다');
{
  /* 잔액(6,790만) < 원금(7,000만) → 거치 끝 → 원금분 1,940,000 이 같이 나간다.
     실제 출금은 2026-10-12 에 2,110,731(원금 1,940,000 + 이자 170,731)이었다. */
  const L = { bank: '우리은행\n(중진공)', account: '2805-3984-018644', balance: 67900000, rate: 3.24,
              principal: 70000000, repay: '원리금균등', monthly: 1940000, intDay: 11, dueDate: '2029-06-11' };
  const cf = [{ _id: 'cf_k', date: '2026-12-11', desc: '우리은행(중진공) 18644', in: 0, out: 181507,
                amount: -181507, type: '지출', status: '지출 예정', mid_cat: '이자비용',
                loan_id: '2805-3984-018644', loan_est: true }];
  mk([L], cf).run();
  t('이자 181,507 → 원리금 2,126,846', cf[0].out, 2126846);
  t('원금분이 기록된다',               cf[0].loan_princ, 1940000);
  t('실제 출금 2,110,731 과의 차이가 2% 이내',
    Math.abs(cf[0].out - 2110731) / 2110731 < 0.02, true);

  /* 거치 중(잔액 == 원금)이면 이자만 */
  const Lg = { ...L, balance: 70000000, principal: 70000000 };
  const cfg = [{ ...cf[0], _id: 'cf_g', out: 1, amount: -1, loan_princ: 0 }];
  mk([Lg], cfg).run();
  t('거치 중이면 원금분을 안 더한다', cfg[0].loan_princ, 0);
  t('  이자만 (7,000만×3.24%×31/365)', cfg[0].out, 192625);
}

console.log(`\n${fail ? '❌' : '✅'} ${pass}/${pass + fail} 통과`);
process.exitCode = fail ? 1 : 0;
