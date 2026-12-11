/**
 * loan-ingest — Supabase Edge Function
 *
 * 대출 목록 cat_data('loan_data') 을 **읽고, 지정한 필드만 덧쓴다.**
 * publishable 키는 RLS 에 막혀 cat_data 를 읽지도 쓰지도 못하므로 service_role 을 가진 이 함수를 경유.
 *
 * ⚠ 전체 교체를 하지 않는 이유: 대출 탭의 엑셀 업로드는 전체 교체라, 사람이 대시보드에서
 *   직접 고친 값(차환 계획·비고 등)이 조용히 사라진다. 여기서는 match 로 행을 찾아
 *   set 에 담긴 필드만 바꾸고 나머지는 손대지 않는다.
 *
 * 세 가지 모드:
 *   • 조회 { secret, inspect: true }
 *     현재 loan_data 를 그대로 돌려준다. 쓰기 없음. **덮어쓰기 전에 반드시 이걸로 먼저 볼 것.**
 *   • 모의 { secret, patch: [...], dryRun: true }
 *     매칭과 diff 만 계산하고 저장하지 않는다. 스크립트가 Edge 쪽 판정을 그대로 확인할 때 쓴다.
 *   • 수정 { secret, patch: [{ match, set }] }
 *
 * 매칭키 (loan-match.mjs 가 판정):
 *   1순위 match.clobeId          — 클로브 bankAccountId
 *   2순위 match.{bank, account}  — 은행 + 계좌 뒷4자리
 *   3순위 match.{balance, rate}  — **레거시.** 새 호출에서 쓰지 말 것
 *
 *   ⚠ balance+rate 를 매칭키로 쓰면 안 되는 이유: 자동 갱신이 바꾸려는 값이 바로 그 둘이라,
 *     한 번 갱신하고 나면 다음 실행에서 같은 행을 못 찾는다. 그래서 clobeId 를 심는다.
 *
 * 덮을 수 있는 칸은 loan-match.mjs 의 LOAN_SETTABLE 하나로만 정의한다.
 * 거기 없는 키(대출구분·자금용도·금리유형·상환방식·담보·차환계획·비고)는 사람 몫이라 조용히 무시된다.
 *
 * 반환: { ok, total, changedCount, changed, notFound, ambiguous, invalid, dryRun }
 */
import { matchLoanRow, diffLoanRow, LOAN_SETTABLE } from './loan-match.mjs';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SECRET       = Deno.env.get('BANK_SYNC_SECRET') || Deno.env.get('CF_SYNC_SECRET') || '';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (d: unknown, s = 200) =>
  new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', ...CORS } });

/* 한 번에 바꿀 수 있는 행 수. 스크립트 쪽 가드와 별개로 Edge 에도 둔다 —
   스크립트를 거치지 않은 호출(수기 curl, 잘못된 자동화)이 목록 전체를 쓸어버리는 걸 막는다.
   의도적으로 더 많이 바꿔야 하면 force:true 를 함께 보낸다. */
const MAX_CHANGED_DEFAULT = 8;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST')    return json({ ok: false, error: 'POST only' }, 405);

  let body: any;
  try { body = await req.json(); } catch { return json({ ok: false, error: 'invalid json' }, 400); }
  if (!SECRET || body?.secret !== SECRET) return json({ ok: false, error: 'unauthorized' }, 401);

  const patch   = Array.isArray(body?.patch) ? body.patch : [];
  const inspect = body?.inspect === true;
  const dryRun  = body?.dryRun === true;
  const force   = body?.force === true;
  if (!inspect && !patch.length) return json({ ok: false, error: 'inspect 또는 patch 가 필요합니다' }, 400);

  try {
    const getRes = await fetch(
      `${SUPABASE_URL}/rest/v1/cat_data?key=eq.loan_data&select=key,data`,
      { headers: { apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}` } },
    );
    if (!getRes.ok) throw new Error(`cat_data 읽기 실패: ${getRes.status}`);
    const got = await getRes.json();
    let cur: any[] = [];
    const raw = got?.[0]?.data;
    if (Array.isArray(raw)) cur = raw;
    else if (typeof raw === 'string') { try { cur = JSON.parse(raw); } catch { cur = []; } }
    if (!Array.isArray(cur)) cur = [];

    if (inspect) return json({ ok: true, total: cur.length, rows: cur, settable: Object.keys(LOAN_SETTABLE) });

    // 기존이 비었는데 덮어쓰면 통째로 날아간다. 수정은 기존 행이 전제라 여기서 막는다.
    if (!cur.length) return json({ ok: false, error: '기존 대출 목록이 비어 있어 수정을 중단했습니다' }, 409);

    const changed: any[] = [], notFound: any[] = [], ambiguous: any[] = [], invalid: any[] = [];

    /* ⚠ 2단계로 나눈다. 1단계에서 전부 계산해 두고, 가드를 통과한 뒤에만 2단계에서 행에 쓴다.
       한 번에 쓰면서 세면 가드에 걸렸을 때 이미 바뀐 행이 남는다. */
    const staged: Array<{ row: any; diff: any; how: string }> = [];
    for (const p of patch) {
      const m = p?.match || {};
      const r = matchLoanRow(cur, m);
      if (r.error)      { invalid.push({ match: m, error: r.error }); continue; }
      if (r.ambiguous)  { ambiguous.push({ match: m, count: r.ambiguous, how: r.how }); continue; }
      if (r.notFound)   { notFound.push({ match: m, how: r.how }); continue; }

      const { diff, errors } = diffLoanRow(r.row, p?.set || {});
      if (errors.length) invalid.push({ match: m, error: errors.join(' / ') });
      if (!Object.keys(diff).length) continue;      // 바뀔 게 없다 — 재실행해도 안전(멱등)
      staged.push({ row: r.row, diff, how: r.how });
    }

    const cap = Number.isFinite(body?.maxChanged) ? Number(body.maxChanged) : MAX_CHANGED_DEFAULT;
    if (!force && staged.length > cap) {
      return json({
        ok: false, blocked: true, total: cur.length, changedCount: 0,
        error: `변경 행이 ${staged.length}건으로 한도 ${cap}건을 넘어 중단했습니다. 의도한 것이면 force:true 를 보내세요.`,
        wouldChange: staged.map((s) => ({ bank: s.row.bank, account: s.row.account, how: s.how, diff: s.diff })),
        notFound, ambiguous, invalid,
      }, 409);
    }

    for (const s of staged) {
      for (const [k, d] of Object.entries(s.diff)) s.row[k] = (d as any).to;
      changed.push({ bank: s.row.bank, product: s.row.product, account: s.row.account, how: s.how, diff: s.diff });
    }

    if (changed.length && !dryRun) {
      // ⚠ POST 로 upsert 하려면 반드시 ?on_conflict=key 를 붙여야 한다. 없으면
      //   Prefer: resolution=merge-duplicates 가 무시되고 23505(중복키)로 409 가 난다.
      const putRes = await fetch(`${SUPABASE_URL}/rest/v1/cat_data?on_conflict=key`, {
        method: 'POST',
        headers: {
          apikey: SERVICE_ROLE, Authorization: `Bearer ${SERVICE_ROLE}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify([{ key: 'loan_data', data: cur }]),
      });
      if (!putRes.ok) throw new Error(`cat_data 저장 실패: ${putRes.status} ${await putRes.text()}`);
    }
    return json({ ok: true, dryRun, total: cur.length, changedCount: changed.length, changed, notFound, ambiguous, invalid });
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message || e) }, 500);
  }
});
