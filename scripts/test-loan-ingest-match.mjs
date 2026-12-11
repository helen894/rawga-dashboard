#!/usr/bin/env node
/**
 * test-loan-ingest-match.mjs — loan-ingest 의 매칭·형변환·diff 회귀 테스트.
 *
 * 왜 있는가 (2026-12-11)
 *   대출 탭을 자동 갱신하려면 "같은 행"을 매번 다시 찾아야 한다. 종전 Edge 는 **balance+rate**
 *   로 행을 찾았는데, 자동 갱신이 바꾸려는 값이 바로 그 둘이다 — 한 번 갱신하면 다음 실행에서
 *   같은 행을 못 찾고, 못 찾은 걸 '신규'로 오해하면 중복 행이 생긴다. clobeId 를 심어 끊는다.
 *
 * 무엇을 지키는가
 *   (1) clobeId 가 1순위, 없으면 (은행 + 계좌 뒷4자리) 로 내려간다
 *   (2) 다른 clobeId 가 이미 박힌 행은 뒷4자리 폴백에서 제외   — 재연결 사고 방지
 *   (3) 뒷4자리가 겹쳐도 은행이 다르면 안 걸린다              — 기업 4021/1021 전례
 *   (4) 노출 자리가 4개 미만이면 매칭하지 않는다              — 못 찾는 게 오매칭보다 낫다
 *   (5) 중진공처럼 클로브에 없는 행은 건드리지 않는다
 *   (6) LOAN_SETTABLE 밖의 칸(상환방식·담보·비고…)은 무시한다  — 사람이 적은 값은 기계가 안 건드린다
 *   (7) 쓰레기 값(금리 0·99%, 날짜 아님, clobeId 0)은 입구에서 막는다
 *   (8) 같은 값이면 diff 가 비어 재실행해도 안전하다(멱등)
 *   (9) index.html 의 편집 폼이 clobeId 를 보존한다            — 한 번 고치면 끊기던 자리
 *
 * 판정 로직은 Edge 가 쓰는 loan-match.mjs 를 그대로 가져다 쓴다. 사본을 만들면 배포본과 갈린다.
 * 쓰는 법: node scripts/test-loan-ingest-match.mjs
 */
import { readFileSync } from 'node:fs';
import {
  loanTail4, loanBankKey, matchLoanRow, diffLoanRow, coerceLoanField, LOAN_SETTABLE,
} from '../supabase/functions/loan-ingest/loan-match.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}\n      받음: ${a}\n      기대: ${b}`); }
};

/* 실제 loan_data 를 본뜬 표본. 중진공 4건은 클로브에 없다. */
const mkRows = () => ([
  { bank: '기업은행', account: '487-060219-32-00033', balance: 200000000,  rate: 5.2685, intAmount: 866054,  repay: '만기일시', memo: '사람이 적은 값' },
  { bank: '기업은행', account: '487-060219-32-00035', balance: 500000000,  rate: 4.7889, intAmount: 1968041, repay: '만기일시' },
  { bank: '국민은행', account: '810116-04-597409',    balance: 3200000000, rate: 3.17,   intAmount: 8337534, repay: '만기일시', collateral: '토지' },
  { bank: '국민은행', account: '810116-04-597722',    balance: 200000000,  rate: 3.98,   intAmount: 654246 },
  { bank: '국민은행', account: '810116-04-597735',    balance: 190000000,  rate: 4.04,   intAmount: 630904 },
  { bank: '국민은행', account: '810116-04-598927',    balance: 2364909091, rate: 3.35,   intAmount: 2557321 },
  { bank: '우리은행\n(중진공)', account: '2805-3984-018644', balance: 70000000,  rate: 2.5 },
  { bank: '우리은행\n(중진공)', account: '2805-4032-218366', balance: 200000000, rate: 2.5 },
  { bank: '우리은행\n(중진공)', account: '2805-4140-818238', balance: 400000000, rate: 2.5 },
  { bank: '우리은행\n(중진공)', account: '2700-4666-218984', balance: 300000000, rate: 2.5 },
]);

console.log('\n[1] 계좌 뒷4자리·은행 식별');
{
  t('하이픈 섞인 계좌',        loanTail4('810116-04-597409'), '7409');
  t('마스킹된 계좌',          loanTail4('******-**-**4051'), '4051');
  t('0 으로 시작하는 뒷자리',  loanTail4('487-060219-32-00033'), '0033');
  t('노출 3자리 → 판별 불가',  loanTail4('*******409'.replace(/\d{4}$/, '409')), null);
  t('빈 값',                  loanTail4(''), null);
  t('은행명 줄바꿈 무시',      loanBankKey('우리은행\n(중진공)'), '우리');
  t('영문 섞인 은행명',        loanBankKey('KB국민은행'), '국민');
}

console.log('\n[2] 매칭 — clobeId 1순위, 뒷4자리 2순위');
{
  const rows = mkRows();
  rows[2].clobeId = 125976;                                    // 7409 만 연결돼 있다
  t('clobeId 로 바로 찾는다',
    (() => { const r = matchLoanRow(rows, { clobeId: 125976 }); return [r.how, r.row.account]; })(),
    ['clobeId', '810116-04-597409']);

  t('clobeId 가 아직 없으면 뒷4자리로 내려간다',
    (() => { const r = matchLoanRow(rows, { clobeId: 125977, bank: '국민은행', account: '810116-04-597722' });
             return [r.how, r.row.account]; })(),
    ['뒷4자리(clobeId 첫 연결)', '810116-04-597722']);

  t('계좌만 줘도 찾는다(첫 실행)',
    (() => { const r = matchLoanRow(rows, { bank: '기업은행', account: '487-060219-32-00033' }); return r.row.balance; })(),
    200000000);

  /* ★ 재연결 사고 방지: 7409 는 125976 에 묶여 있다. 다른 clobeId 로 같은 뒷4자리를 노려도 안 걸려야 한다. */
  t('다른 clobeId 가 박힌 행은 폴백에서 제외',
    matchLoanRow(rows, { clobeId: 999999, bank: '국민은행', account: '810116-04-597409' }).notFound, true);

  t('뒷4자리 같아도 은행 다르면 안 걸린다',
    matchLoanRow(rows, { bank: '신한은행', account: '111-222-597409' }).notFound, true);

  t('노출 4자리 미만이면 매칭 자체를 거부',
    !!matchLoanRow(rows, { bank: '국민은행', account: '**409' }).error, true);

  t('매칭키가 없으면 거부',
    !!matchLoanRow(rows, { bank: '국민은행' }).error, true);
}

console.log('\n[3] 중진공 보호 — 클로브에 없는 행은 안 건드린다');
{
  const rows = mkRows();
  /* 클로브 은행 7건의 뒷4자리 어느 것도 중진공 4건과 겹치지 않는다. 겹치면 이 테스트가 깨진다. */
  const clobe = ['0033', '0035', '7409', '7722', '7735', '8927', '4051'];
  const kosme = rows.filter(r => r.bank.includes('중진공')).map(r => loanTail4(r.account));
  t('클로브 뒷4자리와 중진공 뒷4자리가 겹치지 않는다',
    clobe.filter(c => kosme.includes(c)), []);
  t('중진공 계좌로는 클로브 매칭이 안 잡힌다',
    matchLoanRow(rows, { bank: '국민은행', account: '2805-4032-218366' }).notFound, true);
}

console.log('\n[4] 형변환·검증 — 쓰레기 값은 입구에서 막는다');
{
  t('금리 "4.17%" → 4.17',      coerceLoanField('rate', '4.17%'), { ok: true, value: 4.17 });
  t('금액 콤마 제거',           coerceLoanField('balance', '2,884,909,091'), { ok: true, value: 2884909091 });
  t('금리 0% 는 거부',          coerceLoanField('rate', 0).ok, false);
  t('금리 99% 는 거부',         coerceLoanField('rate', 99).ok, false);
  t('날짜 아닌 값 거부',        coerceLoanField('dueDate', '2031.08.25').ok, false);
  t('없는 날짜 거부(2026-02-30)', coerceLoanField('dueDate', '2026-02-30').ok, false);
  t('정상 날짜 통과',           coerceLoanField('dueDate', '2031-08-25'), { ok: true, value: '2031-08-25' });
  t('빈 날짜는 허용(지움)',     coerceLoanField('dueDate', ''), { ok: true, value: '' });
  t('clobeId 0 거부',           coerceLoanField('clobeId', 0).ok, false);
  t('clobeId 소수 거부',        coerceLoanField('clobeId', 1.5).ok, false);
  t('intDay 32 거부',           coerceLoanField('intDay', 32).ok, false);
  t('intDay 30 통과',           coerceLoanField('intDay', '30'), { ok: true, value: 30 });
  t('덮을 수 없는 칸 거부',      coerceLoanField('repay', '원금분할').ok, false);
  t('limit 칸이 열려 있다',      'limit' in LOAN_SETTABLE, true);
  t('상환방식은 닫혀 있다',      'repay' in LOAN_SETTABLE, false);
  t('담보는 닫혀 있다',          'collateral' in LOAN_SETTABLE, false);
}

console.log('\n[5] diff — 멱등성과 사람 칸 보호');
{
  const rows = mkRows();
  const row = rows[5];                                        // 8927
  const set = { clobeId: 149514, balance: 2884909091, rate: 3.35, intAmount: 6082848, limit: 3280000000 };

  const d1 = diffLoanRow(row, set);
  t('바뀌는 칸만 잡는다 (rate 는 이미 3.35)',
    Object.keys(d1.diff).sort(), ['balance', 'clobeId', 'intAmount', 'limit']);
  t('검증 오류 없음', d1.errors, []);

  for (const [k, v] of Object.entries(d1.diff)) row[k] = v.to;  // 적용
  t('같은 값으로 재실행하면 diff 가 빈다(멱등)',
    Object.keys(diffLoanRow(row, set).diff), []);

  /* ★ 사람 칸 보호: 상환방식·담보·비고를 보내도 무시되고, 기존 값이 그대로 남아야 한다. */
  const human = diffLoanRow(rows[2], { repay: '원금분할', collateral: '', memo: '지움', rate: 3.29 });
  t('사람 칸은 diff 에 안 들어온다', Object.keys(human.diff), ['rate']);
  t('기존 담보 값이 그대로', rows[2].collateral, '토지');

  const bad = diffLoanRow(rows[3], { rate: 0, intAmount: 698136 });
  t('나쁜 칸만 건너뛰고 나머지는 적용(부분 성공)', Object.keys(bad.diff), ['intAmount']);
  t('건너뛴 칸은 errors 에 남는다', bad.errors.length, 1);
}

console.log('\n[6] 실제 수치 — 클로브 7건이 전부 유일하게 매칭되나');
{
  const rows = mkRows();
  const clobe = [
    { clobeId: 56029,  bank: '기업은행', account: '487-060219-32-00033' },
    { clobeId: 56030,  bank: '기업은행', account: '487-060219-32-00035' },
    { clobeId: 125976, bank: '국민은행', account: '810116-04-597409' },
    { clobeId: 125977, bank: '국민은행', account: '810116-04-597722' },
    { clobeId: 125978, bank: '국민은행', account: '810116-04-597735' },
    { clobeId: 149514, bank: '국민은행', account: '810116-04-598927' },
    { clobeId: 206897, bank: '국민은행', account: '810116-04-644051' },   // 탭에 없는 신규
  ];
  const got = clobe.map(c => { const r = matchLoanRow(rows, c); return r.row ? 'hit' : (r.notFound ? 'new' : 'err'); });
  t('6건 매칭 + 4051 은 신규', got, ['hit','hit','hit','hit','hit','hit','new']);

  // 전부 연결한 뒤 두 번째 실행 — 이제 clobeId 로만 걸려야 한다
  clobe.slice(0, 6).forEach(c => { matchLoanRow(rows, c).row.clobeId = c.clobeId; });
  t('두 번째 실행은 전부 clobeId 매칭',
    clobe.slice(0, 6).map(c => matchLoanRow(rows, { clobeId: c.clobeId }).how),
    Array(6).fill('clobeId'));

  /* ★ 종전 balance+rate 매칭이 왜 못 쓰는지: 잔액을 갱신하고 나면 옛 키로는 못 찾는다. */
  const r8927 = rows[5];
  r8927.balance = 2884909091;
  t('옛 키(balance+rate)는 갱신 후 행을 잃는다',
    matchLoanRow(rows, { balance: 2364909091, rate: 3.35 }).notFound, true);
  t('clobeId 는 갱신 후에도 찾는다',
    matchLoanRow(rows, { clobeId: 149514 }).row.balance, 2884909091);
}

console.log('\n[7] index.html — 편집 폼이 clobeId 를 보존하나');
{
  const src = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const i = src.indexOf('async function saveLoanModal(');
  const body = src.slice(i, i + 900);
  t('saveLoanModal 을 찾았다', i > 0, true);
  /* 빈 객체로 시작하면 LOAN_FIELDS 밖의 키가 편집 한 번에 날아간다. */
  t('빈 객체로 시작하지 않는다', /const obj\s*=\s*\{\s*\}\s*;/.test(body), false);
  t('기존 행에서 출발한다', /const obj\s*=\s*_loanEditIdx\s*!=\s*null/.test(body), true);
}

console.log('\n[8] Edge 가 같은 모듈을 쓰나');
{
  const ts = readFileSync(new URL('../supabase/functions/loan-ingest/index.ts', import.meta.url), 'utf8');
  t('loan-match.mjs 를 import 한다', ts.includes("from './loan-match.mjs'"), true);
  t('자체 SETTABLE 사본이 없다',  /const\s+SETTABLE\s*=/.test(ts), false);
  t('자체 sameRow 사본이 없다',   /const\s+sameRow\s*=/.test(ts), false);
  t('Edge 에도 변경 한도가 있다', ts.includes('MAX_CHANGED_DEFAULT'), true);
  t('dryRun 모드가 있다',        ts.includes('dryRun'), true);
}

console.log(`\n${fail ? '❌' : '✅'} ${pass}/${pass + fail} 통과`);
process.exitCode = fail ? 1 : 0;
