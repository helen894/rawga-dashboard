#!/usr/bin/env node
/**
 * test-card-plan.mjs — 법인카드 대금 예정(generateCardPlanned) 회귀 테스트.
 *
 * 왜: 이 함수는 **기존 예정 행의 금액을 덮어쓴다**. 일할 환산은 날마다 정확해지므로
 * 한 번 만들고 굳히면 의미가 없어서 그렇게 했는데, 덮어쓰기는 사람이 손으로 고친 금액을
 * 날려버릴 수 있다. 보호 조건(상태·card_est_amt)이 조용히 깨지는 게 진짜 위험이라
 * 사람 기억 대신 이 테스트가 잡는다.
 *
 * 어떻게: index.html 은 단일 파일이라 import 가 안 된다. 필요한 함수 소스를 이름으로
 * 잘라내(중괄호 균형) new Function 으로 격리 실행한다. 즉 **배포되는 코드 그대로**를
 * 검사한다 — 복붙본이 아니다. 함수 이름이 바뀌면 여기서 '없음: 이름' 으로 터진다.
 *
 * 실행:
 *   node scripts/test-card-plan.mjs      # 실패하면 exit 1
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');

/* 이름으로 함수/상수 소스를 잘라낸다 (중괄호 균형) */
function grab(name){
  const i = html.indexOf(`function ${name}(`);
  if (i < 0) throw new Error('없음: ' + name);
  let d = 0, started = false;
  for (let j = html.indexOf('{', i); j < html.length; j++){
    if (html[j] === '{') { d++; started = true; }
    else if (html[j] === '}') { d--; if (started && d === 0) return html.slice(i, j+1); }
  }
  throw new Error('불균형: ' + name);
}
const NAMES = ['cardVisibleTail','cardMatchIssuer','cardApprovalDetail','cardMedian','cardApprovalUpTo',
               'cardIngestWatermarkDay','loanShiftToBizDay','normalizeCFRow','normalizeCFAmount',
               'normalizeCFStatus','normalizeCFDate','excelDateToStr',
               /* 2026-10-23(43731c9) 부터 generateCardPlanned 가 쓴다. 스텁으로 때우지 않고
                  실물을 뽑는다 — 건너뛰기 판정이 틀리면 예정 행이 되살아나는 그 버그다. */
               'prunePlanSkip','isPlanSkipped','generateCardPlanned'];
const consts = html.match(/const CARD_PLAN_ISSUERS[\s\S]*?const CARD_PRORATE_MIN_DAYS = \d+;/)[0]
  /* 화살표 const 라 grab(함수 선언 탐색)으로는 못 뽑는다. 여기 베껴 두면 본체와 갈라지므로
     소스에서 그대로 꺼내 붙인다. */
  + '\n' + html.match(/const planSkipKey = [\s\S]*?;\n/)[0];

let TODAY = '2026-08-18';
const prelude = `
  let cfData=[], cardData=[], corpCardTxData=[], _cardLoaded=true, _cfIdCounter=1000;
  let saves=0, toasts=[], _cardGapSuspects=[];
  const todayKST = () => TODAY;
  const getBigCat = () => '고정비';
  const saveData = () => { saves++; };
  const showToast = (m) => toasts.push(m);
  /* planSkip 은 '그 달은 만들지 마라' 기록. 빈 배열 = 아무것도 안 건너뜀 = 원래 시나리오. */
  let planSkip = [];
  const savePlanSkip = () => {};
`;
const src = prelude + consts + '\n' + NAMES.map(grab).join('\n') + `
  ;globalThis.__api = {
    set today(v){ TODAY = v; },
    set cf(v){ cfData = v; }, get cf(){ return cfData; },
    set cards(v){ cardData = v; }, set tx(v){ corpCardTxData = v; },
    run: (t) => generateCardPlanned(t),
    get saves(){ return saves; }, resetSaves(){ saves = 0; },
    get gaps(){ return _cardGapSuspects; },
  };
`;
new Function('TODAY', src)(TODAY);
const api = globalThis.__api;

/* ── 고정 시나리오: 국민 1장, 결제 15일 ───────────────────────────── */
const CARDS = [{ issuer:'국민', cardNo:'4265-8697-2583-0814', payDay:15, status:'활성' }];
/* 승인액: 5·6·7월 각 300만(완결) + 8월 1~16일 매일 10만 */
function mkTx(){
  const t = [];
  for (const m of ['05','06','07'])
    t.push({ card_no:'************0814', use_date:`2026-${m}-10`, billing_amount:3000000 });
  for (let d = 1; d <= 16; d++)
    t.push({ card_no:'************0814', use_date:`2026-08-${String(d).padStart(2,'0')}`, billing_amount:100000 });
  return t;
}
const EXPECT_PRORATE = Math.round(1600000 * 31 / 16);   // 8월 16일까지 160만 → 310만
const AVG = 3000000;

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? '  ✅' : '  ❌'} ${label}${ok ? '' : `\n       기대 ${JSON.stringify(want)}\n       실제 ${JSON.stringify(got)}`}`);
  ok ? pass++ : fail++;
};
const setup = (rows, today='2026-08-18') => {
  api.today = today; api.cards = CARDS; api.tx = mkTx(); api.cf = rows; api.resetSaves();
};
const cardRow = (o) => ({ _id:'x_'+(o.date||'2026-09-15'), date:o.date||'2026-09-15',
  desc:'국민카드 대금(추정)', in:0, out:o.out,
  amount:-o.out, type:'지출', status:o.status||'지출 예정', card_bill_id:'card_국민',
  card_basis:o.basis||'최근 3개월 평균', ...(o.est!==undefined?{card_est_amt:o.est}:{}) });
/* 10/15(=9월 사용분, 미래월이라 평균 고정)도 같이 깔아 둔다. 안 그러면 그 행이 새로 생성되면서
   saves 가 1 이 되어 '갱신 때문에 저장됐는지' 를 가릴 수 없다. */
const withNext = (row) => [row, cardRow({ date:'2026-10-15', out:AVG, est:AVG })];
const find = () => api.cf.find(r => r.card_bill_id==='card_국민' && r.date==='2026-09-15');

console.log(`\n[1] 신규 생성 — 8월 진행 중(16일 적재) → 일할 환산 ${EXPECT_PRORATE.toLocaleString()}`);
setup([]); api.run(false);
check('금액', find()?.out, EXPECT_PRORATE);
check('근거', find()?.card_basis, '2026-08 일할환산(16일)');
check('card_est_amt 기록', find()?.card_est_amt, EXPECT_PRORATE);

console.log('\n[2] 기존 행 갱신 — 우리가 만든 값 그대로면 새 값으로 덮는다');
setup(withNext(cardRow({ out:AVG, est:AVG }))); api.run(false);
check('금액 갱신', find()?.out, EXPECT_PRORATE);
check('amount 동기화', find()?.amount, -EXPECT_PRORATE);
check('저장 호출', api.saves, 1);

console.log('\n[3] 사람이 금액을 고친 행 — 건드리지 않는다');
setup(withNext(cardRow({ out:5555555, est:AVG }))); api.run(false);
check('금액 유지', find()?.out, 5555555);
check('저장 안 함', api.saves, 0);

console.log('\n[4] 실제 거래로 바뀐 행 — 건드리지 않는다');
setup(withNext(cardRow({ out:AVG, est:AVG, status:'실제 지출' }))); api.run(false);
check('금액 유지', find()?.out, AVG);
check('중복 생성 없음', api.cf.filter(r=>r.date==='2026-09-15'&&r.card_bill_id==='card_국민').length, 1);
check('저장 안 함', api.saves, 0);

console.log('\n[5] 구 행(card_est_amt 없음) — 현재 금액을 생성값으로 보고 갱신한다');
setup(withNext(cardRow({ out:AVG }))); api.run(false);
check('금액 갱신', find()?.out, EXPECT_PRORATE);
check('card_est_amt 채움', find()?.card_est_amt, EXPECT_PRORATE);

console.log('');
console.log('[5b] 스탬프 없는 행을 사람이 고친 경우 — 보호돼야 한다');
/* 시나리오: 파이프 계산값과 저장값이 같아 갱신이 안 일어난 행(= card_est_amt 미기록)을
   사람이 실제 청구서 금액으로 고쳤다. 다음 로드에서 추정치로 되돌려지면 안 된다.
   2026-08-18 비씨 8/24 실제 청구(18,544,957) 반영 때 드러난 구멍. */
/* ⚠ 금액'과' 근거가 둘 다 계산값과 같아야 한다. 하나라도 다르면 갱신이 돌면서
   스탬프가 찍혀 버그가 가려진다 — 실제 비씨 8/24 행이 바로 이 '완전 일치' 상태였다. */
setup(withNext(cardRow({ out: EXPECT_PRORATE, basis: '2026-08 일할환산(16일)' })));
api.run(false);                                      // 1회차 — 여기서 스탬프가 남아야 한다
check('1회차에 스탬프 기록', find()?.card_est_amt, EXPECT_PRORATE);
find().out = 18544957; find().amount = -18544957;    // 사람이 실제 청구서로 수정
api.resetSaves(); api.run(false);                    // 2회차
check('사람 수정값 유지', find()?.out, 18544957);
check('되돌리지 않음', api.saves, 0);


console.log('\n[6] 게이트 — 8월 5일이면 아직 3개월 평균');
setup([], '2026-08-05'); api.run(false);
const r6 = api.cf.find(r => r.card_bill_id==='card_국민' && r.date==='2026-09-15');
check('평균 사용', r6?.out, AVG);
check('근거', r6?.card_basis, '최근 3개월 평균');

console.log('');
console.log('[6b] 일회성 대형 거래는 평균 재료에서 빠진다');
/* 시나리오: 2026-08-21 고위드 2.57억 실화. 5·6·7월이 평범한데 한 달에 초대형 1건이 섞이면
   종전 평균은 8배로 튀었다. 여기서는 재료를 5·6·7월로 만들고 7월에 대형 1건을 넣는다.
   ⚠ 대형 건이 든 달은 '완결월 실적' 으로는 그대로 쓰여야 한다 — 빠지는 건 평균 재료일 때만. */
api.today = '2026-08-05'; api.cards = CARDS; api.cf = []; api.resetSaves();
api.tx = [
  ...['05','06'].map(m => ({ card_no:'************0814', use_date:`2026-${m}-10`, billing_amount:3000000 })),
  { card_no:'************0814', use_date:'2026-07-10', billing_amount:3000000 },
  { card_no:'************0814', use_date:'2026-07-21', billing_amount:257287500 },   // 고위드급 1건
];
api.run(false);
/* 8/5 이면 게이트(7일) 미달이라 9/15·10/15 는 평균을 쓴다. 평균 재료 5·6·7월에서 대형 건만 빠져
   (300만+300만+300만)/3 = 300만 이 나와야 한다. 종전 방식이면 (300만+300만+2억6029만)/3 = 8,876만. */
const r6b = api.cf.find(r => r.card_bill_id==='card_국민' && r.date==='2026-09-15');
check('대형건 제외 평균', r6b?.out, 3000000);
check('근거에 제외 표시', r6b?.card_basis, '최근 3개월 평균(대형 1건 제외)');

console.log('');
console.log("[6c] 대형 건이 든 달이 완결월 실적이면 그 건을 빼지 않는다");
/* 8/1 기준이면 7월이 완결월이고 8/15 결제의 대응 사용월이 7월 → 실적 2억 6,329만 이 그대로 나와야 한다.
   실제로 그날 결제되는 돈이라 빼면 과소계상이다. */
api.today = '2026-08-01'; api.cf = []; api.resetSaves(); api.run(false);
const r6c = api.cf.find(r => r.card_bill_id==='card_국민' && r.date==='2026-08-17');   // 8/15=토 → 8/17
check('실적은 대형건 포함', r6c?.out, 260287500);
check('근거', r6c?.card_basis, '2026-07 승인액');

console.log('\n[7] 멱등성 — 같은 날 두 번 돌려도 변화 없음');
setup([]); api.run(false); const first = find()?.out; api.resetSaves(); api.run(false);
check('금액 동일', find()?.out, first);
check('두 번째엔 저장 안 함', api.saves, 0);
check('행 1개', api.cf.filter(r=>r.date==='2026-09-15'&&r.card_bill_id==='card_국민').length, 1);

console.log('\n[8] 사용월 완결 — 9월 1일이면 8월 실적(160만) 확정');
setup([], '2026-09-01'); api.run(false);
const r8 = api.cf.find(r => r.card_bill_id==='card_국민' && r.date==='2026-09-15');
check('실적 사용', r8?.out, 1600000);
check('근거', r8?.card_basis, '2026-08 승인액');

console.log('\n[9] 승인 수집 끊김 — 마지막 승인월 다음 달이 통째로 0건이면 ⚠ + 평균으로 갱신');
/* 실화(2026-12-03): 신한 승인이 2026-09-24 이후 클로브에서 끊겼다. 사용월 승인액 0 → amt>0 에서
   continue 해 기존 12/15 행(낡은 평균 13,599,055)이 근거 표시 없이 그대로 남아 있었다. */
const GAP_TX = ['07','08','09'].map(m => ({ card_no:'************0814', use_date:`2026-${m}-10`, billing_amount:3000000 }));
const findOn = (d) => api.cf.find(r => r.card_bill_id==='card_국민' && r.date===d);
api.today = '2026-12-03'; api.cards = CARDS; api.tx = GAP_TX; api.resetSaves();
api.cf = [cardRow({ date:'2026-12-15', out:13599055, est:13599055 })];   // 끊기기 전에 만들어진 낡은 행
api.run(false);
const GAP_BASIS = '⚠ 수집 끊김 의심(2026-09 이후 승인 0건) · 최근 3개월 평균';
check('낡은 행이 평균으로 갱신', findOn('2026-12-15')?.out, 3000000);
check('근거에 ⚠ 표시', findOn('2026-12-15')?.card_basis, GAP_BASIS);
check('다음 달 행도 ⚠', findOn('2027-01-15')?.card_basis, GAP_BASIS);
check('의심 카드사 기록', api.gaps, [{ issuer:'국민', lastKey:'2026-09' }]);

console.log('\n[9b] 다음 달이 아직 안 끝났으면 끊김으로 보지 않는다');
/* 10/20 기준 마지막 승인이 9월이어도 10월은 진행 중이라 판단 보류 — 오탐 방지 */
api.today = '2026-10-20'; api.cf = []; api.resetSaves(); api.run(false);
check('의심 없음', api.gaps, []);
check('근거 정상', findOn('2026-11-16')?.card_basis ?? findOn('2026-11-15')?.card_basis, '최근 3개월 평균');

console.log(`\n${fail === 0 ? '✅ 전부 통과' : '❌ 실패 ' + fail + '건'} (${pass}/${pass+fail})`);
process.exitCode = fail ? 1 : 0;
