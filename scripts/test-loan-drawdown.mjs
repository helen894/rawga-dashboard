#!/usr/bin/env node
/**
 * test-loan-drawdown.mjs — 기성(분할) 인출 설명 로직 + 대출 탭 '약정한도/미인출' 회귀 테스트.
 *
 * 왜 있는가 (2026-12-11)
 *   국민 *8927 은 세종 공장 기성 대출이라 공사비가 생길 때마다 잔액이 뛴다
 *   (9/14 +50%, 11/20 +22%). 잔액 변동 20% 임계로는 **매번** 보류된다.
 *   늘 울리는 경보는 아무도 안 본다 — 기계가 설명할 수 있는 증가는 통과시키고
 *   설명되지 않는 변동만 남겨야 보류가 신호가 된다.
 *
 * 무엇을 지키는가
 *   (1) principal>0 이고 지급/신규 인 행만 인출로 센다 — 이자입금·감정평가비는 아니다
 *   (2) 상환 행을 인출로 세지 않는다                    — 반대 방향을 설명에 쓰면 안 된다
 *   (3) 최신부터 누적해 **정확히** 맞을 때만 설명된 것으로 본다(부분 일치는 보류)
 *   (4) 회차를 건너뛰어도(탭이 2회 뒤처져도) 설명된다
 *   (5) 잔액이 줄었으면 설명하지 않는다                 — 상환은 따로 봐야 한다
 *   (6) 인출 이력이 없으면 종전대로 임계에 걸린다       — 근거 없이 통과시키지 않는다
 *   (7) 실제 8927 인출 4건의 합 = 현재 잔액
 *   (8) index.html 의 limit(약정한도) 칸과 loanUndrawn 이 살아 있다
 *
 * 쓰는 법: node scripts/test-loan-drawdown.mjs
 */
import { readFileSync } from 'node:fs';
import { buildDrawdowns, explainBalanceDelta, isDrawdown, isRepayment } from './loan-drawdown.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}\n      받음: ${a}\n      기대: ${b}`); }
};

/* 실제 get_loan_transactions 응답에서 본뜬 표본(8927 = bankAccountId 149514). */
const TX = { items: [
  { bankAccountId: 149514, transactionAt: '2026-12-10T00:00:00', transactionType: '이자입금', principal: 0,         interest: 7466119 },
  { bankAccountId: 149514, transactionAt: '2026-11-20T00:00:00', transactionType: '분할지급', principal: 520000000, interest: 0 },
  { bankAccountId: 149514, transactionAt: '2026-11-10T00:00:00', transactionType: '이자입금', principal: 0,         interest: 6082848 },
  { bankAccountId: 149514, transactionAt: '2026-10-28T00:00:00', transactionType: '분할지급', principal: 390909091, interest: 0 },
  { bankAccountId: 149514, transactionAt: '2026-09-14T00:00:00', transactionType: '분할지급', principal: 990000000, interest: 0 },
  { bankAccountId: 149514, transactionAt: '2026-07-10T00:00:00', transactionType: '일반신규', principal: 984000000, interest: 0 },
  { bankAccountId: 125976, transactionAt: '2026-05-22T00:00:00', transactionType: '감정평가비', principal: 0,       interest: 0 },
  { bankAccountId: 125976, transactionAt: '2026-05-22T00:00:00', transactionType: '일반신규', principal: 3200000000, interest: 0 },
] };

console.log('\n[1] 인출 행 가려내기');
{
  t('분할지급은 인출',        isDrawdown({ transactionType: '분할지급', principal: 520000000 }), true);
  t('일반신규는 인출',        isDrawdown({ transactionType: '일반신규', principal: 984000000 }), true);
  /* ⚠ principal 0 인 행을 세면 가짜 설명이 생긴다. */
  t('이자입금은 인출 아님',    isDrawdown({ transactionType: '이자입금', principal: 0, interest: 7466119 }), false);
  t('감정평가비는 인출 아님',  isDrawdown({ transactionType: '감정평가비', principal: 0 }), false);
  t('원금상환은 인출 아님',    isDrawdown({ transactionType: '원금상환', principal: 100000000 }), false);
  t('원금상환은 상환으로 분류', isRepayment({ transactionType: '원금상환', principal: 100000000 }), true);
  /* 이름이 비슷해도 상환이면 인출로 세지 않는다 */
  t('"분할상환"은 인출 아님',  isDrawdown({ transactionType: '분할상환', principal: 50000000 }), false);
}

console.log('\n[2] 계좌별 이력 — 최신순, 인출만');
{
  const m = buildDrawdowns(TX);
  t('계좌 2개',            [...m.keys()].sort(), [125976, 149514]);
  t('8927 인출 4건',       m.get(149514).length, 4);
  t('최신이 맨 앞',        m.get(149514)[0].date, '2026-11-20');
  t('이자·수수료 행 제외',  m.get(125976).length, 1);
  t('items 없이 배열만 줘도 된다', buildDrawdowns(TX.items).get(149514).length, 4);
}

console.log('\n[3] 잔액 증가 설명 — 정확히 맞을 때만');
{
  const m = buildDrawdowns(TX);
  const l = m.get(149514);

  t('1회차 뒤처짐 (23.65억→28.85억)',
    (() => { const r = explainBalanceDelta(l, 2884909091 - 2364909091); return [r.explained, r.used.length]; })(),
    [true, 1]);

  /* ★ 탭이 두 회차 뒤처져도 설명된다 — 한 주 걸렀다고 사람을 부를 이유가 없다. */
  t('2회차 뒤처짐 (19.74억→28.85억)',
    (() => { const r = explainBalanceDelta(l, 2884909091 - 1974000000); return [r.explained, r.used.length]; })(),
    [true, 2]);

  t('4회차 전부 (0→28.85억)',
    (() => { const r = explainBalanceDelta(l, 2884909091); return [r.explained, r.used.length]; })(),
    [true, 4]);

  /* ★ 부분 일치는 설명이 아니다. 나머지가 무엇인지 모른다는 뜻이고, 그게 사람이 볼 상황이다. */
  t('어중간한 증가는 설명 못 함',  explainBalanceDelta(l, 600000000).explained, false);
  t('인출 합보다 큰 증가도 못 함', explainBalanceDelta(l, 5000000000).explained, false);
  t('1,000원 오차는 허용',        explainBalanceDelta(l, 520000500).explained, true);
  t('1만원 어긋나면 거부',        explainBalanceDelta(l, 520010000).explained, false);

  t('잔액이 줄었으면 설명 안 함',  explainBalanceDelta(l, -100000000).explained, false);
  t('변동 없으면 설명 안 함',      explainBalanceDelta(l, 0).explained, false);
  /* ⚠ 근거가 없으면 통과시키지 않는다 — 3번째 파일을 안 줬을 때의 동작. */
  t('이력이 없으면 설명 못 함',    explainBalanceDelta([], 520000000).explained, false);
  t('이력이 undefined 여도 안 터짐', explainBalanceDelta(undefined, 520000000).explained, false);
}

console.log('\n[4] 실제 수치 — 인출 합이 잔액과 맞나');
{
  const l = buildDrawdowns(TX).get(149514);
  t('8927 인출 4건 합 = 현재 잔액',
    l.reduce((s, d) => s + d.amount, 0), 2884909091);
  t('7409 최초 실행액 = 잔액',
    buildDrawdowns(TX).get(125976)[0].amount, 3200000000);
}

console.log('\n[5] index.html — 약정한도 칸과 미인출 계산');
{
  const src = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  t("LOAN_FIELDS 에 limit 가 있다", /\{\s*k:'limit',/.test(src), true);
  t('loanUndrawn 이 있다',          src.includes('function loanUndrawn('), true);
  t('요약에 undrawn 이 실린다',      /return \{ count:loanData\.length, bal, mi, undrawn, undrawnN, limitSum,/.test(src), true);
  t('표에 미인출 표시가 있다',        src.includes('미인출 ${loanWon(un)}'), true);
  /* 한도는 자동 갱신이 덮는 칸이어야 한다 — Edge 와 어긋나면 화면에만 있고 안 채워진다 */
  t('빈 표 colspan 이 열 수와 맞다',  src.includes('colspan="14" class="empty">등록된 대출이 없습니다'), true);

  /* 화면 로직을 떼어 와 실제로 돌려본다 — 숫자를 여기 다시 적으면 동어반복이다 */
  const i = src.indexOf('function loanUndrawn(');
  const body = src.slice(i, src.indexOf('\n}', i) + 2);
  const loanUndrawn = new Function('loanNum', `${body}; return loanUndrawn;`)(
    (v) => Number(String(v ?? '').replace(/[^0-9.-]/g, '')) || 0);

  t('8927 미인출 = 32.8억 − 28.849억',
    loanUndrawn({ limit: 3280000000, balance: 2884909091 }), 395090909);
  t('4051 미인출 = 25억 − 2.9억',
    loanUndrawn({ limit: 2500000000, balance: 290000000 }), 2210000000);
  t('한도 미입력이면 0',       loanUndrawn({ balance: 200000000 }), 0);
  t('전액 인출이면 0',         loanUndrawn({ limit: 200000000, balance: 200000000 }), 0);
  /* 잔액이 한도를 넘는 건 데이터 오류지만, 음수를 토해내 화면을 깨뜨리진 않는다 */
  t('잔액 > 한도여도 음수 아님', loanUndrawn({ limit: 100000000, balance: 200000000 }), 0);
}

console.log(`\n${fail ? '❌' : '✅'} ${pass}/${pass + fail} 통과`);
process.exitCode = fail ? 1 : 0;
