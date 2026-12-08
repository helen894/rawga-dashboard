#!/usr/bin/env node
/**
 * card-billing-rollback — 아마란스 청구(A10B:)로 교체한 기간을 교체 전 행으로 되돌린다.
 *
 * 사용:
 *   node scripts/card-billing-rollback.mjs <백업.json> --from YYYY-MM-DD --to YYYY-MM-DD [--apply]
 *   기본은 미리보기(쓰기 없음). --apply 를 줘야 실제로 바꾼다.
 *
 * <백업.json> 은 교체 직전에 inspect 로 떠 둔 { rows: [...], total } 형식.
 *   2026-12-04 7~10월: Downloads\카드_청구교체_백업_7-11월_교체전_20261204.json
 *
 * 하는 일 (순서 중요):
 *   1) 현재 탭에서 [from, to] 의 A10B 행 → 지울 대상.
 *   2) 백업 행(A10B 아닌 것) 중 지금 탭에 없는 것 → 되살릴 대상. [from, to] 안이거나,
 *      차단목록(replaced)에 있는 클로브 행(해외 경계 건: 청구 10/31 ↔ 클로브 11/01).
 *      '아무 기간이나 빠진 행 전부' 로 넓히지 않는다 — 교체 후 클로브가 취소로 지운 행이 되살아난다.
 *      없음 판정: approval_id 있으면 그 키, 없으면(수기 엑셀분) _id 또는 사용일|카드|가맹점|금액.
 *   3) billingMeta: 되살릴 클로브 id 를 차단목록에서 뺀다(force). confirmedThrough 는 그대로 둔다 —
 *      날짜 하나라 가운데 기간만 빼낼 수 없으므로, 대신 4)에서 bypassConfirmed 로 넣는다.
 *   4) 적재: cancels = A10B 행, rows = 되살릴 행, bypassConfirmed:true.
 *
 * ⚠ 되돌린 기간도 확정 구간 날짜 안에 남는다 → 이후 클로브 적재·엑셀 업로드는 계속 막힌다(수기 행 보호엔 오히려 맞다).
 * ⚠ 교체 후 A10B 행에서 손본 계정과목은 사라진다(되살린 행은 백업 시점 계정과목).
 */
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
const FROM = opt('--from'), TO = opt('--to'), APPLY = args.includes('--apply');
const file = args.find((a, i) => !a.startsWith('--') && !['--from', '--to'].includes(args[i - 1]));
if (!file || !/^\d{4}-\d{2}-\d{2}$/.test(FROM) || !/^\d{4}-\d{2}-\d{2}$/.test(TO) || FROM > TO) {
  console.error('사용법: node scripts/card-billing-rollback.mjs <백업.json> --from YYYY-MM-DD --to YYYY-MM-DD [--apply]');
  process.exit(1);
}

const EDGE = 'https://invcrngnxzvmkgzxixvh.supabase.co/functions/v1/card-ingest';
const SUPA_PUBLISHABLE_KEY = 'sb_publishable_tHnMnc-2W0dTu3ACNUSlGw_7jxxK-75';   // 공개 키(index.html 과 동일), 인증은 secret
const secret = readFileSync('C:/Users/RAWGA/AppData/Local/rawga/bank-sync.secret', 'utf8').trim();
const call = async (b) => {
  const r = await fetch(EDGE, { method: 'POST',
    headers: { apikey: SUPA_PUBLISHABLE_KEY, Authorization: `Bearer ${SUPA_PUBLISHABLE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, ...b }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(`Edge ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return j;
};
const won = n => Math.round(n).toLocaleString('ko-KR');
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const ck = r => [r.use_date, r.card_no, r.merchant, Number(r.billing_amount)].join('|');

/* inspect 는 500건에서 자른다 → 10일 단위로 읽고, 잘렸으면 중단 */
async function readRange(from, to) {
  const out = [];
  for (let s = from; s <= to; s = addDays(s, 10)) {
    const e = addDays(s, 9) < to ? addDays(s, 9) : to;
    const r = await call({ inspect: { from: s, to: e } });
    if (r.matched >= 500) throw new Error(`inspect 절단 ${s}~${e} (${r.matched}건) — 구간을 줄여야 한다`);
    out.push(...r.rows);
  }
  return out;
}

const backup = JSON.parse(readFileSync(file, 'utf8'));
const bRows = (Array.isArray(backup) ? backup : backup.rows || []).filter(r => !String(r.approval_id || '').startsWith('A10B:'));
if (!bRows.length) { console.error('백업에 되살릴 행이 없습니다'); process.exit(1); }
const bMax = bRows.reduce((m, r) => (r.use_date > m ? r.use_date : m), '');

const meta = await call({ billingMeta: { list: true } });
const replaced = new Set(meta.replacedIds || []);

const cur = await readRange(FROM, bMax > TO ? bMax : TO);
const curAid = new Set(cur.map(r => r.approval_id).filter(Boolean));
const curRid = new Set(cur.map(r => r._id));
const curCk = new Set(cur.filter(r => !r.approval_id).map(ck));
const present = r => r.approval_id ? curAid.has(r.approval_id) : (curRid.has(r._id) || curCk.has(ck(r)));
const kill = cur.filter(r => r.approval_id.startsWith('A10B:') && r.use_date >= FROM && r.use_date <= TO);
const restore = bRows.filter(r => !present(r)
  && ((r.use_date >= FROM && r.use_date <= TO) || (r.approval_id && replaced.has(r.approval_id))));
const sum = l => l.reduce((t, r) => t + (Number(r.billing_amount) || 0), 0);
const unblock = restore.map(r => r.approval_id).filter(id => id && replaced.has(id));

console.log(`확정 구간 ${meta.after.confirmedThrough || '(없음)'} 유지 · 차단목록 ${replaced.size}건 중 ${unblock.length}건 해제`);
console.log(`지울 청구 행 ${kill.length}건 ${won(sum(kill))}원 · 되살릴 행 ${restore.length}건 ${won(sum(restore))}원 (수기 ${restore.filter(r => !r.approval_id).length}건)`);
const outside = restore.filter(r => r.use_date < FROM || r.use_date > TO);
if (outside.length) console.log(`  (기간 밖 경계 건 ${outside.length}건: ${outside.map(r => `${r.use_date} ${r.merchant}`).join(', ')})`);
if (!kill.length && !restore.length) { console.log('할 일 없음'); process.exit(0); }

const metaReq = { force: true, removeReplaced: unblock };
const rowsReq = {
  bypassConfirmed: true,
  cancels: kill.map(r => r.approval_id),
  rows: restore.map(r => ({ use_date: r.use_date, card_alias: r.card_alias, card_no: r.card_no, merchant: r.merchant,
    billing_amount: r.billing_amount, memo: r.memo, approval_id: r.approval_id || '' })),
};

if (!APPLY) {
  if (unblock.length) {
    const m = await call({ billingMeta: { ...metaReq, dryRun: true } });
    console.log('\n[미리보기] 차단 해제:', JSON.stringify({ before: m.before, after: m.after, removedReplaced: m.removedReplaced }));
  }
  const d = await call({ ...rowsReq, dryRun: true });
  console.log('[미리보기] 교체:', JSON.stringify({ removed: d.removed, added: d.added, bypassed: d.bypassed, blocked: d.blocked, skipped: d.skipped }));
  console.log('\n실제 실행: 같은 명령에 --apply');
} else {
  if (unblock.length) {
    const m = await call({ billingMeta: metaReq });
    console.log('차단 해제:', JSON.stringify({ before: m.before, after: m.after, removedReplaced: m.removedReplaced }));
  }
  const res = await call(rowsReq);
  console.log('교체:', JSON.stringify({ removed: res.removed, added: res.added, bypassed: res.bypassed, blocked: res.blocked, skipped: res.skipped, total: res.total }));
  if (res.added !== restore.length) console.error(`⚠ 되살릴 ${restore.length}건 중 ${res.added}건만 들어감 — skipped ${res.skipped}`);
  else console.log('완료. 은행 결제 대조로 확인할 것.');
}
