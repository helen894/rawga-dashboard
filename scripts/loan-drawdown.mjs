/**
 * loan-drawdown — 기성(분할) 인출로 잔액 증가를 설명하는 순수 로직
 *
 * 왜 있는가 (2026-12-11)
 *   국민 *8927 · *4051 은 세종 공장 **기성 대출**이다. 공사비가 생기면 은행이 시공업체에
 *   직접 지급하고 잔액만 는다 — 로가 통장을 거치지 않으므로 cf_data 에는 흔적이 없다.
 *   그래서 자동 갱신 쪽에서 보면 "잔액이 설명 없이 5.2억 뛰었다" 로 보이고,
 *   잔액 변동 임계(20%)에 **매번** 걸려 사람을 부른다. 8927 은 9/14 +50%, 11/20 +22% 였다.
 *
 *   늘 울리는 경보는 아무도 안 본다. 그래서 기계가 스스로 설명할 수 있는 증가는 통과시키고,
 *   **설명되지 않는 변동만** 보류한다 — 그게 원래 이 가드가 잡으려던 것이다.
 *
 * 쓰는 쪽: scripts/loan-clobe-sync.mjs, scripts/test-loan-drawdown.mjs
 */

/* 잔액을 늘리는 거래. 은행마다 이름이 달라 패턴으로 본다.
   클로브 실측: 국민 = `일반신규`(최초) / `분할지급`(기성 회차). */
const DRAW_RE  = /지급|신규|실행|증액/;
/* 잔액을 줄이는 거래. 설명에 쓰면 안 되므로 따로 가른다. */
const REPAY_RE = /상환|회수/;

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const day = (v) => String(v ?? '').slice(0, 10);

export function isDrawdown(tx) {
  const t = String(tx?.transactionType ?? '');
  /* ⚠ principal 이 0 인 행(이자입금·감정평가비)을 인출로 세면 가짜 설명이 생긴다. */
  return n(tx?.principal) > 0 && DRAW_RE.test(t) && !REPAY_RE.test(t);
}
export function isRepayment(tx) {
  return n(tx?.principal) > 0 && REPAY_RE.test(String(tx?.transactionType ?? ''));
}

/* get_loan_transactions 응답(또는 그 items 배열)에서 계좌별 인출 이력을 뽑는다. 최신순. */
export function buildDrawdowns(res) {
  const items = Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []);
  const map = new Map();
  for (const tx of items) {
    if (!isDrawdown(tx)) continue;
    const id = Number(tx?.bankAccountId);
    if (!Number.isFinite(id)) continue;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push({ date: day(tx.transactionAt), amount: Math.round(n(tx.principal)), type: String(tx.transactionType ?? '') });
  }
  for (const list of map.values()) list.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return map;
}

/**
 * 잔액 증가분이 최근 인출로 설명되는지 본다.
 *
 * 최신 인출부터 하나씩 더해가며 delta 와 맞는 지점을 찾는다 — 탭이 몇 회차 뒤처져 있어도
 * (한 번 건너뛰었어도) 설명된다. 누적합이 delta 를 넘어서면 더 볼 필요가 없다.
 *
 * ⚠ 부분 일치는 설명으로 치지 않는다. "5.2억 중 3억만 인출로 설명됨" 은 나머지 2.2억이
 *   무엇인지 모른다는 뜻이고, 그건 정확히 사람이 봐야 하는 상황이다.
 */
export function explainBalanceDelta(list, delta, tol = 1000) {
  const d = Math.round(n(delta));
  if (d <= 0) return { explained: false, used: [], sum: 0 };
  const draws = Array.isArray(list) ? list : [];
  let sum = 0;
  const used = [];
  for (const dw of draws) {
    sum += dw.amount;
    used.push(dw);
    if (Math.abs(sum - d) <= tol) return { explained: true, used: [...used], sum };
    if (sum > d + tol) break;                 // 넘어섰다 — 더 더해도 멀어지기만 한다
  }
  return { explained: false, used: [], sum: 0 };
}
