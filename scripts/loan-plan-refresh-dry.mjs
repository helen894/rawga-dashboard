#!/usr/bin/env node
/**
 * loan-plan-refresh-dry — 대시보드가 다음 부팅 때 고칠 '대출 이자 예정' 금액을 미리 보여준다.
 *
 * 왜 있는가 (2026-12-11)
 *   generateLoanPlanned 는 같은 (loan_id, 날짜) 행이 있으면 건너뛰기만 했다. 그래서 대출 탭의
 *   잔액·금리를 고쳐도 **예정 금액은 옛 값으로 굳었다.** 2026-12-11 자동 갱신 직후 15건이
 *   889만원 과소였고, 그중 국민 8927 한 건이 568만원이었다.
 *   이제는 어긋나면 갱신한다 — 이 스크립트는 그 결과를 **쓰기 전에** 보여준다.
 *
 * ⚠ 이 스크립트는 아무것도 쓰지 않는다. 실제 갱신은 사람이 대시보드를 열 때 일어난다.
 *
 * 판정식은 index.html 에서 떼어 와 쓴다. 여기 다시 적으면 화면과 갈린다.
 * 쓰는 법: node scripts/loan-plan-refresh-dry.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';

const SECRET_FILE = 'C:/Users/RAWGA/AppData/Local/rawga/bank-sync.secret';
const PK = 'sb_publishable_tHnMnc-2W0dTu3ACNUSlGw_7jxxK-75';
const secret = readFileSync(SECRET_FILE, 'utf8').trim();
const call = async (fn, body) => {
  const r = await fetch(`https://invcrngnxzvmkgzxixvh.supabase.co/functions/v1/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: PK, Authorization: `Bearer ${PK}` },
    body: JSON.stringify({ secret, ...body }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(`${fn} ${r.status}: ${j.error ?? '?'}`);
  return j;
};

/* index.html 에서 함수 본문을 그대로 떼어 온다 */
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
const loanNum = (v) => Number(String(v ?? '').replace(/[^0-9.-]/g, '')) || 0;
const api = new Function('loanNum', 'LOAN_AMORT', `
  ${grab('loanDaysInMonth')} ${grab('loanIsAmort')} ${grab('loanInGrace')}
  return { loanDaysInMonth, loanIsAmort, loanInGrace };`)(loanNum, ['원리금균등', '원금분할']);

const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const loans = (await call('loan-ingest', { inspect: true })).rows ?? [];
const rows  = (await call('cf-clobe-ingest', { inspect: { from: today, to: '2030-12-31' } })).rows ?? [];
const byAcct = new Map(loans.map((l) => [String(l.account || '').trim(), l]));

const won = (v) => Number(v).toLocaleString('ko-KR');
const out = [];
for (const r of rows) {
  if (!r.loan_id || r.status !== '지출 예정') continue;
  const l = byAcct.get(String(r.loan_id).trim());
  if (!l) { out.push({ date: r.date, desc: r.desc, cur: Number(r.out || 0), now: null, note: '대출 탭에 없는 계좌' }); continue; }
  if (loanNum(l.balance) <= 0 || loanNum(l.rate) <= 0) continue;

  /* 화면과 같은 식: 그 달 잔액 × 금리 × 그 달 일수 ÷ 365 (+ 상환 중이면 원금분) */
  const amortive = api.loanIsAmort(l) && !api.loanInGrace(l);
  const princ = amortive ? loanNum(l.monthly) : 0;
  /* off = 이번 달부터 몇 달 뒤인가 — 원금분이 쌓인 만큼 잔액이 줄어든 걸 반영한다 */
  const off = (Number(r.date.slice(0, 4)) - Number(today.slice(0, 4))) * 12
            + (Number(r.date.slice(5, 7)) - Number(today.slice(5, 7)));
  const balAt = Math.max(0, loanNum(l.balance) - princ * Math.max(0, off));
  const amt = Math.round(balAt * loanNum(l.rate) / 100 * api.loanDaysInMonth(r.date.slice(0, 7)) / 365
                         + Math.min(princ, balAt));
  if (amt === Math.round(Number(r.out || 0))) continue;
  out.push({ date: r.date, desc: r.desc, acct: r.loan_id, cur: Math.round(Number(r.out || 0)), now: amt });
}

out.sort((a, b) => (a.date < b.date ? -1 : 1));
console.log(`\n=== 대출 이자 예정 — 다음 대시보드 열 때 갱신될 행 [읽기 전용] · ${today} ===`);
console.log(`대출 탭 ${loans.length}건 · 앞으로의 예정 행 ${rows.filter((r) => r.loan_id && r.status === '지출 예정').length}건 중 ${out.length}건이 어긋남\n`);
if (!out.length) console.log('  어긋난 행이 없습니다.\n');
else {
  console.log('  날짜          계좌                   현재 예정        갱신 후           차이');
  let sum = 0;
  for (const o of out) {
    if (o.now == null) { console.log(`  ${o.date}  ${o.desc.padEnd(22)} ${String(won(o.cur)).padStart(12)}   — ${o.note}`); continue; }
    const d = o.now - o.cur; sum += d;
    console.log(`  ${o.date}  ${String(o.desc).padEnd(22)} ${String(won(o.cur)).padStart(12)} ${String(won(o.now)).padStart(13)} ${String((d > 0 ? '+' : '') + won(d)).padStart(13)}`);
  }
  console.log(`\n  합계 ${sum > 0 ? '+' : ''}${won(sum)}원 ${sum > 0 ? '과소였음' : '과대였음'}`);
  console.log(`\n  ※ 이 스크립트는 쓰지 않습니다. 대시보드를 새로고침하면 위대로 갱신됩니다.\n`);
}
