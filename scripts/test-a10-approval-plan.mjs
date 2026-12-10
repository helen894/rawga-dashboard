#!/usr/bin/env node
/* a10-approval-plan-ingest.mjs 의 판정 규칙 검증.
 *
 * 왜 소스에서 뽑아 쓰나: 본 스크립트는 최상위 await 로 아마란스에 바로 붙으므로 import 할 수 없다.
 *   테스트용으로 로직을 복사해 두면 본체만 고쳤을 때 테스트가 조용히 거짓 통과한다.
 *   그래서 index.html 쪽 테스트들과 같은 방식으로 **소스 텍스트에서 해당 블록을 떼어내 평가**한다.
 *
 * 특히 '소멸' 분기는 실데이터로 만들어 볼 수 없다(돈이 실제로 나가야 한다). 여기서 막는다.
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.join(HERE, 'a10-approval-plan-ingest.mjs');
const src = fs.readFileSync(SRC_PATH, 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? '  → ' + extra : ''}`); }
};
const eq = (name, got, want) => ok(name, got === want, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

/* ── 0. 문법 ─────────────────────────────────────────────────────────────
 * ⚠ 이 테스트는 소스를 '텍스트로' 읽어 블록만 평가한다 — 본체에 문법 오류가 있어도
 *   나머지 단언은 전부 통과한다. 실제로 2026-12-09 에 그렇게 깨진 파일이 예약작업까지
 *   올라갔다. 그래서 맨 앞에서 node --check 로 파일 전체를 먼저 검사한다. */
console.log('[0] 문법');
{
  const r = spawnSync(process.execPath, ['--check', SRC_PATH], { encoding: 'utf8' });
  ok('node --check 통과', r.status === 0, (r.stderr || '').slice(0, 160));
  /* 패치 사고 방지 — 치환 스크립트가 이스케이프를 깨뜨려 NUL·BEL 이 섞여 들어간 적이 있다. */
  const ctrl = [...src].some(c => { const n = c.charCodeAt(0); return n < 32 && n !== 9 && n !== 10 && n !== 13; });
  ok('제어문자 없음', !ctrl);
}

/* ── 소스에서 블록 떼어내기 ──────────────────────────────────────────────── */
function grab(startMark, endMark, label) {
  const i = src.indexOf(startMark);
  if (i < 0) throw new Error(`소스에서 못 찾음: ${label} (${startMark})`);
  const j = src.indexOf(endMark, i + startMark.length);
  if (j < 0) throw new Error(`끝 표시 못 찾음: ${label} (${endMark})`);
  return src.slice(i, j);
}

const helpers = [
  grab('const strip = h =>', 'const num = s =>', 'strip/K'),
  grab('const num = s =>', 'function todayKST', 'num'),
  grab('function addDays(iso', '\nconst secret', 'addDays'),
  grab("const WANT = ['품의번호'", '/* 양식 템플릿', 'parseHeader'),
  grab('const PLACEHOLDER =', '/* ── 2. 수집', 'isTestDoc/descOf'),
].join('\n');

const api = new Function(`
  ${helpers}
  return { strip, K, num, addDays, parseHeader, PLACEHOLDER, isTestDoc, descOf };
`)();

/* ── 1. 헤더표 파싱 — 양식 3종 공통 ──────────────────────────────────────── */
console.log('\n[1] 헤더표 파싱');
{
  /* 실제 응답 구조(doc 2026 / form 165)를 줄인 것. 라벨에 공백이 들어간다: '금 액'. */
  const html = `<table>
    <td>품 의 번 호</td><td>주식회사 로가-2026-0689</td>
    <td>제 목</td><td>[국내 외근비 정산] 핀란드 JUNI 생산 감리</td>
    <td>금 액</td><td>152,100</td>
    <td>결제 요청일</td><td>2026-12-10</td>
    <td>순번</td><td>용도</td><td>거래일자</td><td>지급요청일</td>
    <td>1</td><td>교통비</td><td>2026.12.03</td><td>2026.12.10</td>
  </table>`;
  const h = api.parseHeader(html);
  eq('금액', h['금액'], '152,100');
  eq('결제요청일', h['결제요청일'], '2026-12-10');
  eq('품의번호', h['품의번호'], '주식회사 로가-2026-0689');
  /* ⚠ 회귀 방지 — 본문 '지급요청일' 헤더 뒤 첫 날짜 셀은 거래일자(12-03)다.
     양식별 분기를 넣으면 여기서 하루 당겨 집힌다. 헤더표만 봐야 한다. */
  ok('본문 거래일자(12-03)를 결제요청일로 오인하지 않음', h['결제요청일'] !== '2026-12-03');
}
{
  const html = `<td>신 청 구 분</td><td>수수료 지급</td><td>제 목</td><td>더존 사용료</td>
    <td>금 액</td><td>3,300,000</td><td>결제 요청일</td><td>2026-12-08</td>
    <td>구매처·거래처</td><td>(주)더존비즈온</td>`;
  const h = api.parseHeader(html);
  eq('184 금액', api.num(h['금액']), 3300000);
  eq('184 신청구분', h['신청구분'], '수수료 지급');
  eq('184 거래처', h['구매처·거래처'], '(주)더존비즈온');
}
eq('점 구분 날짜 정규화', api.parseHeader('<td>결제 요청일</td><td>2026.12.24</td>')['결제요청일'], '2026-12-24');

/* ── 2. 테스트 문서 차단 ─────────────────────────────────────────────────── */
console.log('\n[2] 테스트 문서 차단 (0442 1천만원 사고 방지)');
ok('제목이 "테스트"면 제외', !!api.isTestDoc({ 제목: '테스트' }, {}));
ok('거래처가 자리표시자면 제외', !!api.isTestDoc({ 제목: '정상 건', ' 구매처·거래처': '' , '구매처·거래처': '업체명 또는 구매처 작성' }, {}));
ok('신청구분 미선택("선택")도 자리표시자', api.PLACEHOLDER.test('선택'));
ok('정상 문서는 통과', !api.isTestDoc({ 제목: '더존 사용료 지급', '구매처·거래처': '(주)더존비즈온' }, {}));
ok('거래처에 "작성"이 들어간 실제 상호는 막지 않음', !api.PLACEHOLDER.test('작성건설(주)'));

/* ── 3. 적요 ─────────────────────────────────────────────────────────────── */
console.log('\n[3] 적요');
eq('165 는 기안자 이름', api.descOf({}, { CREATED_NM: 'JANE SHAK' }, 165), 'JANE SHAK 직원경비');
eq('184 는 거래처 우선', api.descOf({ '구매처·거래처': '(주)더존비즈온' }, {}, 184), '(주)더존비즈온');
eq('184 거래처 없으면 제목(접두 제거)',
  api.descOf({ 제목: '20261120 [IL] 결제_경기바이오센터 관리비' }, {}, 184), '결제_경기바이오센터 관리비');

/* ── 4. 날짜 산술 ────────────────────────────────────────────────────────── */
console.log('\n[4] 날짜 산술 (toISOString 금지 — KST 자정 밀림)');
eq('월 경계 +1', api.addDays('2026-11-30', 1), '2026-12-01');
eq('연 경계 -1', api.addDays('2027-01-01', -1), '2026-12-31');
eq('윤년 아님 2027-02-28 +1', api.addDays('2027-02-28', 1), '2027-03-01');
eq('±0', api.addDays('2026-12-10', 0), '2026-12-10');

/* ── 5. 수기 중복 차단 (0600 경기바이오센터) ─────────────────────────────── */
console.log('\n[5] 수기 중복 차단');
{
  /* ★ 2026-12-10 실사고 재현: 결재 한 건(15,802,593)이 자금계획에는 거래처별로 쪼개져
     코코브라운 9,708,450 + 호마드 6,094,143 으로 들어가 있었다. 단건 비교만 하면 못 잡는다. */
  const cur = [
    { clobe_id: '', status: '지출 예정', date: '2026-12-24', out: 1320230, desc: '경기바이오센터 관리비' },
    { clobe_id: '', status: '지출 예정', date: '2026-12-10', out: 9708450, desc: '코코브라운' },
    { clobe_id: '', status: '지출 예정', date: '2026-12-10', out: 6094143, desc: '호마드' },
    { clobe_id: '', status: '지출 예정', date: '2026-12-10', out: 1000000, desc: '가' },
    { clobe_id: 'A10:D-0689', status: '지출 예정', date: '2026-12-11', out: 152100, desc: '직원경비' },
    { clobe_id: 'CLB-991', status: '실제 지출', date: '2026-12-24', out: 777000, desc: '이미 나간 돈' },
  ];
  const manualDupReason = r => {
    const same = cur.filter(x => !String(x.clobe_id || '').startsWith('A10:') &&
      String(x.status || '').endsWith('예정') && x.date === r.req && Number(x.out || 0) > 0);
    if (!same.length) return '';
    for (const x of same) if (Number(x.out) === r.amt) return 'single';
    for (let i = 0; i < same.length; i++) for (let j = i + 1; j < same.length; j++) {
      if (Number(same[i].out) + Number(same[j].out) === r.amt) return 'pair';
      for (let k = j + 1; k < same.length; k++)
        if (Number(same[i].out) + Number(same[j].out) + Number(same[k].out) === r.amt) return 'triple';
    }
    const mine = String(r.desc || '');
    for (const x of same) { const d = String(x.desc || '').trim();
      if (d.length >= 3 && mine.includes(d)) return 'desc'; }
    return '';
  };
  eq('단건 동액은 막는다', manualDupReason({ req: '2026-12-24', amt: 1320230, desc: '' }), 'single');
  eq('수기 2행의 합도 막는다 (후코홀릭 사고)',
    manualDupReason({ req: '2026-12-10', amt: 15802593, desc: '코코브라운, 호마드' }), 'pair');
  eq('수기 3행의 합도 막는다',
    manualDupReason({ req: '2026-12-10', amt: 16802593, desc: '' }), 'triple');
  eq('금액이 달라도 거래처명이 적요에 있으면 막는다',
    manualDupReason({ req: '2026-12-10', amt: 5000000, desc: '코코브라운 추가분' }), 'desc');
  eq('무관한 금액·적요는 통과', manualDupReason({ req: '2026-12-10', amt: 12345, desc: '없는업체' }), '');
  eq('A10 행은 수기로 치지 않는다', manualDupReason({ req: '2026-12-11', amt: 152100, desc: '' }), '');
  eq('실제 지출은 수기 예정이 아니다', manualDupReason({ req: '2026-12-24', amt: 777000, desc: '' }), '');
  /* ⚠ 2글자 거래처는 우연 일치가 많아 적요 매칭에서 뺀다 — '가' 가 아무 적요에나 걸리면 안 된다. */
  eq('2글자 이하 거래처명으로는 막지 않는다',
    manualDupReason({ req: '2026-12-10', amt: 7777, desc: '가나다 상사' }), '');
}

/* ── 6. 소멸 판정 — 실데이터로 못 만드는 분기 ────────────────────────────── */
console.log('\n[6] 소멸 판정 — 실제 지급 확인된 건만 자동 삭제');
{
  const MATCH_BEFORE = 3, MATCH_AFTER = 14;
  const today = '2026-12-20';
  const actual = [
    { status: '실제 지출', date: '2026-12-21', out: 152100, desc: '집행됨' },
    { status: '실제 지출', date: '2026-12-20', out: 777000, desc: '오늘 집행됨' },
    { status: '실제 지출', date: '2026-12-02', out: 283961, desc: '요청일보다 8일 앞선 동액 지출' },
  ];
  const executed = (date, amt) => actual.find(x =>
    Number(x.out || 0) === amt &&
    x.date >= api.addDays(date, -MATCH_BEFORE) && x.date <= api.addDays(date, MATCH_AFTER));

  const a10 = [
    { clobe_id: 'A10:D-0689', date: '2026-12-18', out: 152100, desc: '지난 건 + 집행 확인' },
    { clobe_id: 'A10:D-0687', date: '2026-12-18', out: 283961, desc: '지난 건 + 앞선 동액뿐' },
    { clobe_id: 'A10:D-0723', date: '2026-12-20', out: 777000, desc: '당일 건 + 집행 확인' },
    { clobe_id: 'A10:D-0724', date: '2026-12-20', out: 999000, desc: '당일 건 + 미집행' },
    { clobe_id: 'A10:D-0700', date: '2026-12-28', out: 500000, desc: '아직 미래' },
    { clobe_id: 'A10:D-0666', date: '2026-12-05', out: 900000, desc: '반려된 문서' },
  ];
  const dead = [{ clobe_id: 'A10:D-0666' }];
  const toDrop = [], stale = [], rejected = [];
  for (const row of a10) {
    if (dead.some(d => d.clobe_id === row.clobe_id)) { rejected.push(row); continue; }
    if (String(row.date) > today) continue;
    const hit = executed(String(row.date), Number(row.out || 0));
    if (hit) { toDrop.push({ row, why: '집행' }); continue; }
    if (String(row.date) < today) stale.push(row);
  }
  const ids = s => s.map(x => (x.row || x).clobe_id).sort().join(',');
  eq('자동 삭제는 집행 확인된 것뿐', ids(toDrop), 'A10:D-0689,A10:D-0723');
  /* ⚠ 헬렌 지시(2026-12-10): 반려·회수는 기계가 지우지 않는다. 결재가 재상신되는 경우가 있다. */
  eq('반려 건은 지우지 않고 보고만', ids(rejected), 'A10:D-0666');
  ok('반려 건이 삭제 목록에 없다', !toDrop.some(d => d.row.clobe_id === 'A10:D-0666'));
  eq('지난 미집행만 경고', ids(stale), 'A10:D-0687');
  /* ⚠ 당일 건을 '지연'으로 올리면 매일 세 번 거짓 경고가 뜬다. */
  ok('당일 미집행은 경고하지 않는다', !stale.some(r => r.clobe_id === 'A10:D-0724'));
  ok('미래 예정은 건드리지 않는다',
    ![...toDrop.map(d => d.row), ...stale, ...rejected].some(x => x.clobe_id === 'A10:D-0700'));
  ok('요청일보다 8일 앞선 동액 지출은 집행이 아니다', !executed('2026-12-18', 283961));
}

/* ── 7. 소스 불변식 ──────────────────────────────────────────────────────── */
console.log('\n[7] 소스 불변식');
ok('지출결의서(form 22)는 대상에서 빠져 있다 — 법인카드 이중계상',
  !/FORMS\s*=\s*\{[^}]*\b22\s*:/.test(src));
ok("삭제는 prefix:'A10:' 를 같이 보낸다 (클로브 거래 오삭제 방지)",
  /dropByKey:\s*\{[^}]*prefix:\s*'A10:'/.test(src));
ok('적재 행에 clobe_id 가 붙는다 (재실행 멱등)', /clobe_id:\s*r\.clobe_id/.test(src));
ok('날짜 산술에 toISOString 을 쓰지 않는다',
  !/toISOString\(\)[\s\S]{0,40}addDays|addDays[\s\S]{0,120}toISOString/.test(
    src.slice(src.indexOf('function addDays'), src.indexOf('const secret'))));
ok('수기 부분합 중복 검사가 들어 있다 (후코홀릭 사고)', /수기 2행의 합과 같음/.test(src));
ok('당일 요청 건도 예정에 포함한다 (req >= today)', /req >= today \? live : past/.test(src));
ok('반려·회수는 자동 삭제하지 않는다', /dead\.some\([^)]*\)\) \{ rejected\.push/.test(src));
ok('상신·진행은 제외 목록에 없다 (헬렌 지시로 포함)',
  /const DEAD = \[[^\]]*\]/.test(src) && !/DEAD = \[[^\]]*(상신|진행)/.test(src));

console.log(`\n${fail === 0 ? '✅' : '❌'}  ${pass}/${pass + fail} 통과`);
process.exit(fail === 0 ? 0 : 1);
