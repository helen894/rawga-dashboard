#!/usr/bin/env node
/* 아마란스 전자결재 → 자금 대시보드 '예정' 행 자동 적재/소멸.
 *
 * 무엇을 하나
 *   ① 결제 신청서(form 184) · 지출결의서_직원경비(form 165) 중 결제요청일이 오늘보다 미래인 건을
 *      cf_data 에 '지출 예정' 으로 넣는다.
 *   ② 이미 넣어둔 예정 행 중 집행됐거나 반려된 건을 지운다(이중계상 방지).
 *
 * 왜 이 두 양식만인가 (2026-12-09 헬렌 지시)
 *   지출결의서(form 22)는 대부분 법인카드 사용내역이라 카드 파이프라인과 이중계상된다. 제외한다.
 *
 * ★ 금액·결제요청일은 어디서 오나 — 커넥터가 주는 docContents(본문)에는 없다.
 *   상세 API 응답의 contents(결재선+헤더표 포함 전체)에 `금 액` / `결제 요청일` 헤더표가 있다.
 *   양식 3종이 같은 헤더표를 쓰므로 양식별 분기를 넣으면 오히려 틀린다 — 165 본문의 '지급요청일'
 *   헤더 뒤 첫 날짜 셀은 거래일자라 하루 당겨 집힌다.
 *
 * ⚠ 자격증명은 ~/.config/amaranth10-mcp/credentials.json 을 커넥터 코드가 직접 읽는다.
 *   이 스크립트는 비밀번호를 만지지 않는다. 반드시 이 PC에서 로컬로 돌릴 것(외부 IP는 차단된다).
 *
 * 사용법
 *   node scripts/a10-approval-plan-ingest.mjs          # dry run (아무것도 안 바꾼다)
 *   node scripts/a10-approval-plan-ingest.mjs --go     # 실제 적재·삭제
 */
import fs from 'node:fs';
import path from 'node:path';

/* 아마란스 클라이언트 — 저장소에 복사해 둔 vendor 본을 먼저 쓴다.
 * ⚠ 왜 복사본인가 (2026-12-09): MCP 설치 경로(%LOCALAPPDATA% 아래 amaranth10-mcp-local)는
 *   **Windows 작업 스케줄러에서는 보이지 않는다**. 클로드 환경에서만 보여서, 거기서 돌려보면
 *   멀쩡히 되는데 예약작업만 ERR_MODULE_NOT_FOUND 로 조용히 죽는다. 실제로 그렇게 두 번 실패했다.
 *   client.js 는 node 내장 모듈만 쓰므로(외부 의존 0) 파일 하나 복사로 끝난다.
 *   커넥터를 업데이트하면 vendor/amaranth10/client.js 도 같이 갱신할 것. */
const CLIENT_CANDIDATES = [
  new URL('../vendor/amaranth10/client.js', import.meta.url).href,
  'file:///C:/Users/RAWGA/AppData/Local/amaranth10-mcp-local/node_modules/amaranth10-mcp/src/client.js',
];
let Groupware, request;
for (const u of CLIENT_CANDIDATES) {
  try { ({ Groupware, request } = await import(u)); break; } catch { /* 다음 후보 */ }
}
if (!Groupware) {
  console.error('아마란스 클라이언트를 찾을 수 없습니다. 확인한 경로:');
  for (const u of CLIENT_CANDIDATES) console.error('  ' + u);
  process.exit(2);
}

const EDGE = 'https://invcrngnxzvmkgzxixvh.supabase.co/functions/v1/cf-clobe-ingest';
/* 비밀값 파일 후보 - 앞에서부터 찾는다.
 * 첫 번째가 본선이다. %LOCALAPPDATA% 는 클로드 환경에만 있고 이 PC 의 실제 디스크에는
 * 없다(2026-12-11 Test-Path 로 확인: .config 는 True, AppData/Local/rawga 는 False).
 * 두 번째는 저장소의 다른 스크립트 20여 개가 쓰는 옛 경로다 - 클로드 환경에서만 맞는다. */
const SECRET_FILES = [
  'C:/Users/RAWGA/.config/rawga/edge.secret',
  'C:/Users/RAWGA/AppData/Local/rawga/bank-sync.secret',
];
/* Edge 게이트웨이가 verify_jwt=true 라 Authorization 헤더 필요(없으면 401).
   index.html 에 박혀 배포되는 공개 publishable 키라 비밀이 아니다. */
const KEY = 'sb_publishable_tHnMnc-2W0dTu3ACNUSlGw_7jxxK-75';
const LOG_DIR = 'C:/Users/RAWGA/AppData/Local/rawga';

const GO = process.argv.includes('--go');
const CHECK = process.argv.includes('--check');   // 비밀값·연결만 확인하고 끝낸다
const DAYS = Number((process.argv.find(a => a.startsWith('--days=')) || '').slice(7)) || 150;

/* 대상 양식. 22(지출결의서)는 법인카드 이중계상 때문에 의도적으로 뺀다. */
const FORMS = { 184: '결제 신청서', 165: '지출결의서_직원경비' };
/* 결재가 살아 있는 상태만 예정으로 본다. 상신·진행은 미승인이지만 지급 예정이므로 포함(헬렌 지시).
   반려·회수·임시저장은 돈이 안 나가므로 제외하고, 이미 넣어둔 예정 행이 있으면 지운다. */
const DEAD = ['반려', '회수', '임시', '삭제'];
/* 실제 집행 판정 — 결제요청일 근처에 같은 금액의 실제 지출이 있으면 집행된 것으로 본다.
   앞뒤를 다르게 잡는다: 돈은 요청일보다 **먼저 나가는 일이 거의 없고**(자금일정상 앞당길 이유가 없다)
   늦어지는 일은 흔하다. 앞을 넓게 잡으면 우연히 금액이 같은 과거 지출을 집행으로 오인해
   멀쩡한 예정이 사라진다 — 테스트에서 실제로 잡힌 함정이다(2026-12-09). */
const MATCH_BEFORE = 3;
const MATCH_AFTER = 14;

const won = n => Number(n || 0).toLocaleString('ko-KR');
const strip = h => String(h).replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
const K = s => s.replace(/\s+/g, '');
const num = s => Number(String(s ?? '').replace(/[^0-9]/g, '')) || 0;

/* KST 기준 오늘. toISOString() 은 UTC 라 자정 전후로 하루가 틀어진다 — 날짜 산술에 쓰지 않는다. */
function todayKST() {
  /* --today=YYYY-MM-DD : 소멸 판정을 미리 돌려보기 위한 시험용 덮어쓰기.
     --go 와 같이 쓰면 실제 데이터가 바뀌므로 dry run 에서만 쓸 것. */
  const o = (process.argv.find(a => a.startsWith('--today=')) || '').slice(8);
  if (/^\d{4}-\d{2}-\d{2}$/.test(o)) return o;
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
  return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(x.getUTCDate()).padStart(2, '0')}`;
}

/* Edge 비밀값 - 환경변수가 먼저, 없으면 파일 후보를 순서대로 본다.
 * ⚠ 환경변수가 있으면 '내용이 뭐든' 그게 이긴다. 자리표시자를 그대로 넣어 둔 적이 있어
 *   (2026-12-11, 5자짜리) 멀쩡한 파일을 두고도 401 이 났다. --check 가 출처와 길이를
 *   같이 찍는 건 그 구분을 눈으로 하라는 것이다.
 *   값은 Supabase 의 해당 Edge 함수 비밀값과 같아야 한다. */
let secretFrom = '(없음)';
const secret = (() => {
  const env = (process.env.RAWGA_EDGE_SECRET || '').trim();
  if (env) { secretFrom = '환경변수 RAWGA_EDGE_SECRET'; return env; }
  for (const f of SECRET_FILES) {
    try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) { secretFrom = '파일 ' + f; return v; } }
    catch { /* 다음 후보 */ }
  }
  return '';
})();
if (!secret) {
  console.error('Edge 비밀값을 찾을 수 없습니다. 아래 중 하나를 만들어 주세요:');
  console.error('  · 사용자 환경변수 RAWGA_EDGE_SECRET');
  for (const f of SECRET_FILES) console.error('  · 파일 ' + f);
  process.exit(2);
}
async function edge(body) {
  const r = await fetch(EDGE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ secret, ...body }),
  });
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!j.ok) throw new Error(j.error || JSON.stringify(j));
  return j;
}

/* ── 사전 점검 (--check) ──────────────────────────────────────────────────
 * 전체 실행은 결재를 건별로 조회하느라 몇 분 걸린다. 비밀값이 맞는지만 보려고
 * 그걸 기다릴 수는 없어서 빠른 확인 경로를 둔다. 아무것도 바꾸지 않는다.
 * ⚠ 비밀값 자체는 절대 찍지 않는다. 길이와 출처만 보여준다. */
if (CHECK) {
  let bad = 0;
  const line = (ok, label, detail) => {
    console.log(`  ${ok ? 'OK  ' : '실패'} ${label}${detail ? '  — ' + detail : ''}`);
    if (!ok) bad++;
  };
  console.log('사전 점검 (아무것도 바꾸지 않습니다)\n');
  line(true, '아마란스 클라이언트', '로드됨');
  line(!!secret, 'Edge 비밀값', secret ? `${secretFrom} · ${secret.length}자` : '어디에도 없음');

  if (secret) {
    try {
      const r = await edge({ inspect: { from: todayKST(), to: todayKST() } });
      line(true, 'Edge 인증·응답', `cf_data ${r.total}행 읽힘`);
    } catch (e) {
      const m = String(e.message || '');
      line(false, 'Edge 인증·응답',
        /secret|비밀|unauthor|401|403/i.test(m) ? `비밀값이 서버와 다릅니다 (${m.slice(0, 80)})` : m.slice(0, 120));
    }
  }

  try {
    const gw0 = new Groupware();
    const d = await gw0.call((s2, fetch) => request(s2, '/eap/eap105A04', {
      fDocSts: [], page: '1', pageSize: '1', eaBoxId: '1000900', nMenuID: '1001200',
      sfrDt: todayKST().replace(/-/g, ''), stoDt: todayKST().replace(/-/g, ''), sFormId: ['0'],
      periodPicker: 'ARRIVED_DT', sortField: 'ARRIVED_DT', sortType: 'DESC',
      docContentsData: {}, item: {}, useElasticSearch: true, useElasticSearch_new: true,
      pageCode: 'UBA2040', upperMenuNo: '1000900', menuNo: '1001200',
    }, { fetch }));
    line(!!d, '아마란스 로그인', '응답 받음');
  } catch (e) {
    line(false, '아마란스 로그인', String(e.message || '').slice(0, 120));
  }

  console.log(bad === 0
    ? '\n전부 통과 — 예약 실행이 정상 동작합니다.'
    : `\n${bad}건 실패 — 위 항목을 고쳐야 예약 실행이 돕니다.`);
  process.exit(bad === 0 ? 0 : 1);
}

/* ── 1. 아마란스에서 문서 목록 ───────────────────────────────────────────── */
const BOXES = {
  reference: ['/eap/eap105A04', 'UBA2040', 'ARRIVED_DT', '1000900', '1001200', 'map'],
  pending:   ['/eap/eap105A04', 'UBA2020', 'ARRIVED_DT', '1000900', '1001000', 'map'],
  submitted: ['/eap/eap107A04', 'UBA1010', 'REP_DT',     '1000300', '1000400', 'list'],
};
async function listDocs(gw, fromYmd, toYmd) {
  const all = new Map();
  for (const [, [p, pageCode, picker, boxId, menuNo, shape]] of Object.entries(BOXES)) {
    for (let page = 1; page <= 10; page++) {
      const d = await gw.call((s, fetch) => request(s, p, {
        fDocSts: [], page: String(page), pageSize: '100', eaBoxId: boxId, nMenuID: menuNo,
        sfrDt: fromYmd, stoDt: toYmd, sFormId: ['0'], periodPicker: picker,
        sortField: picker, sortType: 'DESC', docContentsData: {}, item: {},
        useElasticSearch: true, useElasticSearch_new: true, pageCode, upperMenuNo: boxId, menuNo,
      }, { fetch }));
      const rows = d?.[shape]?.list || [];
      if (!rows.length) break;
      for (const r of rows) if (!all.has(r.DOC_ID)) all.set(r.DOC_ID, r);
      if (rows.length < 100) break;
    }
  }
  return [...all.values()];
}

/* 헤더표에서 라벨→다음 셀. 라벨 공백은 제거해서 비교한다('금 액' → '금액'). */
const WANT = ['품의번호', '결제요청일', '금액', '신청구분', '제목', '구매처·거래처', '사유'];
function parseHeader(contents) {
  const cells = [];
  const re = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
  let m;
  while ((m = re.exec(contents))) cells.push(strip(m[1]));
  const o = {};
  for (let i = 0; i < cells.length - 1; i++) {
    const k = K(cells[i]);
    if (WANT.includes(k) && o[k] === undefined) o[k] = cells[i + 1];
  }
  if (o['결제요청일']) o['결제요청일'] = String(o['결제요청일']).replace(/\./g, '-').trim();
  return o;
}

/* 양식 템플릿 자리표시자·테스트 문서 걸러내기. 0442 "테스트" 10,000,000원 사고 방지. */
const PLACEHOLDER = /^(선택|업체명 또는 구매처 작성|.*작성)$/;
function isTestDoc(h, row) {
  const title = String(h['제목'] || row.DOC_TITLE || '').trim();
  if (/^(테스트|test)$/i.test(title)) return '제목이 테스트';
  if (PLACEHOLDER.test(String(h['구매처·거래처'] || '').trim())) return '거래처가 양식 자리표시자';
  return '';
}
function descOf(h, row, formId) {
  if (formId === 165) return `${String(row.CREATED_NM || '').trim()} 직원경비`;
  const p = String(h['구매처·거래처'] || '').trim();
  if (p && !PLACEHOLDER.test(p)) return p;
  return String(h['제목'] || row.DOC_TITLE || '')
    .replace(/^\d{6,8}\s*/, '').replace(/^\[[^\]]+\]\s*/, '').slice(0, 40);
}

/* ── 2. 수집 ─────────────────────────────────────────────────────────────── */
const today = todayKST();
const gw = new Groupware();
const fromYmd = addDays(today, -DAYS).replace(/-/g, '');
const toYmd = addDays(today, 60).replace(/-/g, '');
const docs = (await listDocs(gw, fromYmd, toYmd))
  .filter(r => FORMS[Number(r.FORM_ID)] && String(r.DOC_NO || '').startsWith('주식회사 로가-'));

const live = [];   // 미래 예정으로 넣을 건
const dead = [];   // 반려·회수 → 예정 있으면 지울 건
const past = [];   // 결제요청일이 지난 건
const test = [];
for (const r of docs) {
  const fid = Number(r.FORM_ID);
  const d = await gw.call((s, fetch) => request(s, '/eap/eap111A04', {
    doc_id: String(r.DOC_ID), form_id: String(fid), bindType: 'P',
    doc_auth: '0', mode: '', approkey: '', spApprokey: '', docToken: '',
  }, { fetch }));
  const h = parseHeader(d.contents || '');
  const req = h['결제요청일'] || '';
  const amt = num(h['금액']);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req) || amt <= 0) continue;

  const sts = String(r.DOC_STSNM || '').trim();
  const item = {
    doc_no: String(r.DOC_NO), form: FORMS[fid], form_id: fid, req, amt, sts,
    drafter: String(r.CREATED_NM || ''), gubun: String(h['신청구분'] || ''),
    desc: descOf(h, r, fid), title: String(h['제목'] || r.DOC_TITLE || ''),
    clobe_id: `A10:${r.DOC_NO}`,
  };
  const why = isTestDoc(h, r);
  if (why) { test.push({ ...item, why }); continue; }
  if (DEAD.some(x => sts.includes(x))) { dead.push(item); continue; }
  /* 당일 요청 건도 예정으로 본다(2026-12-10 헬렌 지시). 당일에 걸린 고액 건이 예정에도
     실제에도 없는 구멍이 생겨서 — 후코홀릭 15,802,593 이 그 사례. 하루 3회 돌면서
     실제 지급이 확인되는 순간 소멸하므로 이중계상은 길어야 몇 시간이다. */
  (req >= today ? live : past).push(item);
}

/* ── 3. 현재 cf_data 상태 ────────────────────────────────────────────────── */
const span = await edge({ inspect: { from: addDays(today, -60), to: addDays(today, 400) } });
const cur = span.rows || [];
const a10 = cur.filter(r => String(r.clobe_id || '').startsWith('A10:'));
const a10By = new Set(a10.map(r => String(r.clobe_id)));

/* 수기 중복 — 같은 날짜의 '수기(=A10 아님) 예정' 행과 대조한다. 세 가지로 잡는다.
 *   ① 금액이 똑같은 행이 있다              (0600 경기바이오센터 1,320,230)
 *   ② 금액이 수기 행 2~3개의 합과 같다      ★ 2026-12-10 실제 사고:
 *      0723 후코홀릭 생산대금 15,802,593 이 이미 코코브라운 9,708,450 + 호마드 6,094,143
 *      으로 쪼개져 들어가 있었다. 단건 비교만 하던 때라 그대로 적재돼 1,580만원이
 *      이중계상됐다(발견 즉시 삭제). 결재는 한 건인데 자금계획은 거래처별로 쪼개 적는다.
 *   ③ 적요에 수기 행의 거래처명이 들어 있다  (금액이 달라도 같은 건일 수 있다)
 * ⚠ 부분합은 3개까지만 본다. 더 늘리면 우연히 합이 맞는 조합이 생겨 멀쩡한 예정을 빠뜨린다.
 * ⚠ 건너뛴 건은 전부 로그에 이유와 함께 남긴다 — 조용히 사라지면 안 된다. */
function manualDupReason(r) {
  const same = cur.filter(x =>
    !String(x.clobe_id || '').startsWith('A10:') &&
    String(x.status || '').endsWith('예정') &&
    x.date === r.req && Number(x.out || 0) > 0);
  if (!same.length) return '';

  for (const x of same) {
    if (Number(x.out) === r.amt) return `같은 날짜·금액 수기 예정 있음 (${x.desc})`;
  }
  for (let i = 0; i < same.length; i++) {
    for (let j = i + 1; j < same.length; j++) {
      if (Number(same[i].out) + Number(same[j].out) === r.amt) {
        return `수기 2행의 합과 같음 (${same[i].desc} + ${same[j].desc})`;
      }
      for (let k = j + 1; k < same.length; k++) {
        if (Number(same[i].out) + Number(same[j].out) + Number(same[k].out) === r.amt) {
          return `수기 3행의 합과 같음 (${same[i].desc} + ${same[j].desc} + ${same[k].desc})`;
        }
      }
    }
  }
  /* 거래처명이 적요에 그대로 들어 있으면 같은 건으로 본다. 2글자 이하는 우연 일치가 많아 뺀다. */
  const mine = String(r.desc || '');
  for (const x of same) {
    const d = String(x.desc || '').trim();
    if (d.length >= 3 && mine.includes(d)) return `적요에 수기 행 거래처가 들어 있음 (${d})`;
  }
  return '';
}

const toAdd = [], dupSkip = [];
for (const r of live) {
  if (a10By.has(r.clobe_id)) continue;          // 이미 적재됨 (push 도 멱등이지만 로그를 깔끔히)
  const why = manualDupReason(r);
  if (why) { dupSkip.push({ ...r, why }); continue; }
  toAdd.push(r);
}

/* 소멸 판정 ──
   ① 반려·회수된 문서의 예정 행                                  → 삭제
   ② 결제요청일이 지났고 같은 금액의 실제 지출이 ±MATCH_DAYS 안   → 삭제(집행됨)
   ③ 결제요청일이 지났는데 실제 지출이 안 보임                     → 남기고 보고(지연/미집행) */
const actual = cur.filter(x => String(x.status) === '실제 지출');
const executed = (date, amt) => actual.find(x =>
  Number(x.out || 0) === amt &&
  x.date >= addDays(date, -MATCH_BEFORE) && x.date <= addDays(date, MATCH_AFTER));

/* ⚠ 자동 삭제는 '실제 지급이 확인된 건'(= 이중계상) 하나뿐이다(2026-12-10 헬렌 지시).
   반려·회수된 문서의 예정 행도 분명히 틀린 값이지만, 사람이 보고 지우도록 보고만 한다 —
   결재가 되살아나거나 재상신되는 경우가 있어 기계가 지우면 조용히 예측이 빠진다. */
const toDrop = [], stale = [], rejected = [];
for (const row of a10) {
  const cid = String(row.clobe_id);
  if (dead.some(d => d.clobe_id === cid)) { rejected.push(row); continue; }
  if (String(row.date) > today) continue;                   // 아직 미래 — 그대로 둔다
  const hit = executed(String(row.date), Number(row.out || 0));
  if (hit) { toDrop.push({ row, why: `집행 확인 (${hit.date} ${won(hit.out)} ${hit.desc})` }); continue; }
  /* 오늘 건은 아직 하루가 안 끝났다 — '지연'으로 떠들지 않는다. 지난 건만 경고. */
  if (String(row.date) < today) stale.push(row);
}

/* ── 4. 보고 ─────────────────────────────────────────────────────────────── */
const L = [];
const say = s => { L.push(s); console.log(s); };
say(`[${new Date().toLocaleString('ko-KR')}] 아마란스 결재 → 예정 적재  (${GO ? '실행' : 'DRY RUN'})`);
say(`  기안일 ${fromYmd}~${toYmd} · 로가 184/165 ${docs.length}건 확인 · 오늘 ${today}`);

say(`\n■ 추가 ${toAdd.length}건${toAdd.length ? '' : ' (없음)'}`);
for (const r of toAdd) {
  say(`   + ${r.req} ${won(r.amt).padStart(11)}  ${r.sts.padEnd(3)} ${r.doc_no.slice(-4)} ${r.form.slice(0, 4)} | ${r.desc}`);
}
if (dupSkip.length) {
  say(`\n■ 수기 중복으로 건너뜀 ${dupSkip.length}건 — 대시보드에 같은 날짜·금액 예정이 이미 있음`);
  for (const r of dupSkip) say(`   · ${r.req} ${won(r.amt).padStart(11)} ${r.doc_no.slice(-4)} | ${r.desc}\n       └ ${r.why}`);
}
if (test.length) {
  say(`\n■ 테스트 문서로 제외 ${test.length}건`);
  for (const r of test) say(`   · ${r.req} ${won(r.amt).padStart(11)} ${r.doc_no.slice(-4)} | ${r.title.slice(0, 30)} (${r.why})`);
}
say(`\n■ 소멸(실제 지급 확인) ${toDrop.length}건${toDrop.length ? '' : ' (없음)'}`);
for (const d of toDrop) say(`   - ${d.row.date} ${won(d.row.out).padStart(11)} | ${d.row.desc} → ${d.why}`);
if (rejected.length) {
  say(`\n⚠ 문서가 반려·회수됐는데 예정 행이 남아 있는 건 ${rejected.length}건 — 자동으로 지우지 않습니다. 확인 필요`);
  for (const r of rejected) say(`   ! ${r.date} ${won(r.out).padStart(11)} | ${r.desc}`);
}
if (stale.length) {
  say(`\n⚠ 예정일이 지났는데 집행이 안 보이는 건 ${stale.length}건 — 지우지 않았습니다. 확인 필요`);
  for (const r of stale) say(`   ! ${r.date} ${won(r.out).padStart(11)} | ${r.desc}`);
}

/* ── 5. 반영 ─────────────────────────────────────────────────────────────── */
if (GO && toAdd.length) {
  const rows = toAdd.map(r => ({
    date: r.req, in: 0, out: r.amt, status: '지출 예정',
    desc: `${r.desc} (${r.doc_no.replace('주식회사 ', '')})`,
    /* 직원경비는 기존 중분류가 확실하다. 결제신청서는 신청구분만으로 계정을 단정할 수 없어
       비워 둔다 — 대시보드에서 미분류로 떠서 사람이 분류한다(잘못 찍는 것보다 낫다). */
    mid: r.form_id === 165 ? '직원경비정산' : '',
    clobe_id: r.clobe_id,
  }));
  const res = await edge({ action: 'push', rows });
  say(`\npush → 추가 ${res.added} · 건너뜀 ${res.skipped} · 전체 ${res.total}`);
  const big = rows.filter(r => r.mid === '직원경비정산')
    .map(r => ({ clobe_id: r.clobe_id, big_cat: '판매관리비' }));
  if (big.length) {
    const p = await edge({ patch: big });
    say(`patch(big_cat) → ${p.patched ?? 0}건`);
  }
}
if (GO && toDrop.length) {
  try {
    const res = await edge({ dropByKey: { clobeIds: toDrop.map(d => String(d.row.clobe_id)), prefix: 'A10:' } });
    say(`dropByKey → 삭제 ${res.deleted} · 전체 ${res.total}`);
  } catch (e) {
    say(`⚠ 소멸 실패(Edge 에 dropByKey 미배포?): ${e.message}`);
    say('   → 위 "소멸" 목록을 대시보드에서 손으로 지워주세요.');
  }
}
if (!GO) say('\n--go 를 붙이면 실제로 반영합니다.');

try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  fs.appendFileSync(path.join(LOG_DIR, 'a10-approval-plan.log'),
    L.join('\n') + '\n' + '-'.repeat(70) + '\n', 'utf8');
} catch { /* 로그 실패로 작업을 망치지 않는다 */ }
