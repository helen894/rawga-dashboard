/* ─────────────────────────────────────────────────────────────────────────
 * 인사이트 로그 화면 (2026-12-08) · 초안
 *
 * 1단계 네 덩이 중 마지막. SQL(20261208_insight_log.sql) · 규칙(reuse-rules-phase1.js)
 * · 카드(reuse-card-phase1.js) 와 짝이다.
 *
 * 왜 탭 하나를 더 쓰나
 *   ④ 운영으로 내리면 안 된다. 운영은 '매일 볼 것이 아닌' 자리고, 인사이트는 매주 본다.
 *   구조 재편(9탭→4영역) 전까지는 탭으로 두고, 재편 때 ① 현황 안으로 들어간다.
 *
 * 설계에서 옮겨 온 것
 *   · 행동과 기한이 없으면 등록되지 않는다 — DB CHECK 가 막지만 폼에서 먼저 막는다.
 *   · 재사용 횟수는 읽기 전용이다. 여기서 손으로 고칠 수 없다(insight_use 로만 는다).
 *   · '효과 없음'도 지우지 않는다. 퇴역은 retired_at.
 *   · A(적용)와 B(재발)를 한 숫자로 세지 않는다 — 상단 3칸의 레버리지는 A 만.
 * ───────────────────────────────────────────────────────────────────────── */

/* ══ ① HTML — 탭 버튼 한 줄 + 패널 ═══════════════════════════════════════

   탭 줄(라인 748 근처, '입출금 내역' 다음)에:
     <div class="tab" data-tab="insight">인사이트</div>

   패널(아무 패널 뒤에):

<div class="panel" id="panel-insight">
  <style>
    #panel-insight .ins-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:12px;}
    #panel-insight .ins-head h2{font-size:18px;margin:0;}
    #panel-insight .ins-head .sub{font-size:12px;color:var(--text3);}
    #panel-insight .ins-kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:14px;}
    #panel-insight .ins-kpi{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:13px 15px;}
    #panel-insight .ins-kpi .k{font-size:12px;color:var(--text3);}
    #panel-insight .ins-kpi .v{font-family:var(--mono);font-size:22px;font-weight:700;margin-top:3px;}
    #panel-insight .ins-kpi.lever{background:var(--brand-deep);border-color:var(--brand-deep);color:#fff;}
    #panel-insight .ins-kpi.lever .k{color:var(--brand-light);}
    #panel-insight table{width:100%;border-collapse:collapse;font-size:13px;}
    #panel-insight thead th{background:var(--bg3);text-align:left;padding:9px 10px;font-weight:600;white-space:nowrap;}
    #panel-insight tbody td{padding:11px 10px;border-bottom:1px solid var(--border2);vertical-align:top;}
    #panel-insight .ins-title{font-weight:600;}
    #panel-insight .ins-obs{color:var(--text3);font-size:12px;}
    #panel-insight .ins-badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;}
    #panel-insight .st-결정대기{background:var(--brand-dark);color:#fff;}
    #panel-insight .st-행동중{background:var(--card2);border:1px dashed var(--border);color:var(--text2);}
    #panel-insight .st-효과확인{background:var(--brand-deep);color:#fff;}
    #panel-insight .st-효과없음{background:var(--card2);border:1px solid var(--border);color:var(--text3);}
    #panel-insight .st-보류{background:var(--card2);color:var(--text3);}
    #panel-insight .ins-reuse{font-family:var(--mono);font-weight:700;text-align:right;}
    #panel-insight .ins-rule{font-family:var(--mono);font-size:11px;color:var(--text3);}
    #panel-insight tr.retired{opacity:.5;}
    #panel-insight .ins-foot{margin-top:12px;font-size:12px;color:var(--text3);line-height:19px;}
  </style>

  <div class="ins-head">
    <div>
      <h2>인사이트 로그</h2>
      <div class="sub">행동과 기한이 없으면 등록되지 않습니다 · 효과 판정 전은 자산으로 세지 않습니다</div>
    </div>
    <div>
      <button class="btn" onclick="openInsightForm()">+ 인사이트</button>
      <button class="btn ghost" onclick="renderInsightPanel()">새로고침</button>
    </div>
  </div>

  <div class="ins-kpis" id="ins-kpis"></div>
  <div class="reuse-wrap" id="reuse-insight"></div>   <!-- 후보 카드가 여기 뜬다 -->
  <div id="ins-table"></div>
  <div class="ins-foot">
    쌓인 개수가 아니라 <b>다시 쓰인 횟수</b>를 셉니다. 재사용은 손으로 고칠 수 없습니다 —
    후보 카드에서 '맞습니다'를 누를 때만 늘어납니다.
  </div>

  <div class="loan-modal hidden" id="insight-modal">
    <div class="loan-modal-box">
      <h3 id="insight-modal-title">인사이트 등록</h3>
      <div class="loan-form" id="insight-form"></div>
      <div class="loan-modal-act">
        <button class="btn ghost" onclick="closeInsightForm()">취소</button>
        <button class="btn" onclick="saveInsightForm()">저장</button>
      </div>
    </div>
  </div>
</div>

   ⚠ 모달은 대출 모달의 클래스(.loan-modal / .loan-modal-box / .loan-form)를 그대로 쓴다.
     새 CSS 를 만들지 않는다 — 두 벌이 되면 한쪽만 고치는 사고가 난다.
 ══ */


/* ══ ② 폼 정의 ═══════════════════════════════════════════════════════════ */

const INSIGHT_FIELDS = [
  { k:'occurred_on', label:'시점',        type:'date', star:true },
  { k:'title',       label:'알게 된 것(한 줄)', type:'text', star:true,
    hint:'해석을 쓴다. "현금이 줄었다"가 아니라 "저점을 만드는 건 만기다"' },
  { k:'observation', label:'보이는 것',   type:'area', star:true, hint:'숫자·사실' },
  { k:'reason',      label:'왜 그런가',   type:'area' },
  { k:'action',      label:'그래서 무엇을 하나', type:'area', star:true,
    hint:'⚠ 비우면 등록되지 않는다' },
  { k:'owner',       label:'담당',        type:'text', star:true },
  { k:'due',         label:'기한',        type:'date', star:true },
  { k:'kind',        label:'종류',        type:'select', star:true,
    opts:['A','B'], optLabels:{ A:'A · 적용 재사용(자산)', B:'B · 재발 감지(경보)' },
    hint:'B 는 레버리지 카운트에 들어가지 않는다' },
  { k:'status',      label:'상태',        type:'select',
    opts:['결정대기','행동중','효과확인','효과없음','보류'] },
  { k:'metric',      label:'효과지표',    type:'text', hint:'저점 / 커버리지 / 예측오차 …' },
  { k:'metric_before', label:'적용 전',   type:'num' },
  { k:'metric_after',  label:'적용 후',   type:'num' },
  { k:'source',      label:'출처',        type:'text', hint:'주간리포트 / 적중도분석 / 대사 …' },
];

/* 탐지 규칙을 붙이는 칸 — 선택이다. 안 붙이면 후보가 뜨지 않을 뿐 등록은 된다. */
const INSIGHT_RULES = [
  { code:'',   label:'(탐지 안 함)',          target:'' },
  { code:'R1', label:'R1 · 결정 기한 임박',    target:'loan' },
  { code:'R2', label:'R2 · 회수일 공란',       target:'ar'   },
  { code:'R3', label:'R3 · 만기 집중',         target:'loan' },
  { code:'R4', label:'R4 · 안전선 하회 지속',  target:'cf'   },
];

let insightData = [];        // insight + reuse_count 조인 결과
let _insightEditId = null;


/* ══ ③ 읽기 ═══════════════════════════════════════════════════════════════ */

async function loadInsights() {
  if (!_supa) return;
  /* 뷰(insight_reuse)와 본체를 따로 읽어 메모리에서 붙인다.
     ⚠ 뷰에 FK 가 없어 PostgREST 임베딩이 안 된다 — 조인하려 들지 말 것. */
  const [a, b, c] = await Promise.all([
    _supa.from('insight').select('*').order('occurred_on', { ascending: false }),
    _supa.from('insight_reuse').select('insight_id, reuse_count, rejected_total, last_used_at'),
    _supa.from('insight_trigger').select('insight_id, rule_code, target_type, params, enabled'),
  ]);
  if (a.error) { console.warn('[insight] 조회 실패:', a.error.message); insightData = []; return; }

  const reuse = new Map((b.data || []).map(r => [r.insight_id, r]));
  const trig  = new Map();
  for (const t of (c.data || [])) trig.set(t.insight_id, t);

  insightData = (a.data || []).map(i => ({
    ...i,
    reuse_count   : reuse.get(i.id)?.reuse_count    || 0,
    rejected_total: reuse.get(i.id)?.rejected_total || 0,
    trigger       : trig.get(i.id) || null,
  }));
}

async function renderInsightKpis() {
  const box = document.getElementById('ins-kpis');
  if (!box) return;
  const { data } = await _supa.from('insight_summary').select('*').maybeSingle();
  const s = data || { insight_total: 0, acted_total: 0, reuse_total: 0 };
  box.innerHTML = String(html`
    <div class="ins-kpi"><div class="k">등록된 인사이트</div><div class="v">${s.insight_total}건</div></div>
    <div class="ins-kpi"><div class="k">행동으로 이어진 것</div><div class="v">${s.acted_total}건</div></div>
    <div class="ins-kpi lever"><div class="k">다시 쓰인 횟수 · 레버리지</div><div class="v">${s.reuse_total}회</div></div>
  `);
}

function renderInsightTable() {
  const box = document.getElementById('ins-table');
  if (!box) return;
  if (!insightData.length) {
    box.innerHTML = `<div style="padding:30px;text-align:center;color:var(--text3)">
      아직 없습니다. 이번 주 리포트를 쓰면서 알게 된 것을 한 줄 남겨 보십시오.</div>`;
    return;
  }

  box.innerHTML = String(html`<table>
    <thead><tr>
      <th>시점</th><th>알게 된 것</th><th>그래서 한 행동</th>
      <th>상태</th><th>탐지</th><th style="text-align:right">재사용</th><th></th>
    </tr></thead>
    <tbody>${insightData.map(i => html`
      <tr class="${i.retired_at ? 'retired' : ''}">
        <td style="white-space:nowrap" class="ins-rule">${i.occurred_on}</td>
        <td>
          <div class="ins-title">${i.title}</div>
          <div class="ins-obs">${i.observation}</div>
        </td>
        <td>
          ${i.action}
          <div class="ins-obs">${i.owner} · ${i.due}</div>
        </td>
        <td style="white-space:nowrap">
          <span class="ins-badge st-${i.status}">${i.status}</span>
          ${i.kind === 'B' ? html`<div class="ins-obs">재발</div>` : ''}
          ${i.metric && (i.metric_after != null)
            ? html`<div class="ins-obs">${i.metric} ${i.metric_after}</div>` : ''}
        </td>
        <td class="ins-rule">
          ${i.trigger
            ? html`${i.trigger.rule_code}${i.trigger.enabled ? '' : raw(' <span style="color:var(--amber)">꺼짐</span>')}`
            : '—'}
          ${i.trigger && !i.trigger.enabled
            ? html`<br><a href="#" onclick="toggleInsightRule('${i.id}','${i.trigger.rule_code}',true);return false;">다시 켜기</a>`
            : ''}
        </td>
        <td class="ins-reuse">
          ${i.kind === 'A' ? html`${i.reuse_count}` : html`<span style="color:var(--text3)">—</span>`}
          ${i.rejected_total ? html`<div class="ins-obs">기각 ${i.rejected_total}</div>` : ''}
        </td>
        <td style="white-space:nowrap">
          <a href="#" onclick="openInsightForm('${i.id}');return false;">수정</a>
          ${i.retired_at
            ? html` · <a href="#" onclick="retireInsight('${i.id}',false);return false;">되살리기</a>`
            : html` · <a href="#" onclick="retireInsight('${i.id}',true);return false;">퇴역</a>`}
        </td>
      </tr>`)}
    </tbody></table>`);
}

async function renderInsightPanel() {
  await loadInsights();
  renderInsightTable();
  await renderInsightKpis();
  await renderReuseCards('insight');
}


/* ══ ④ 등록 · 수정 ════════════════════════════════════════════════════════ */

function openInsightForm(id, preset = {}) {
  _insightEditId = id || null;
  const I = id ? (insightData.find(x => x.id === id) || {}) : {
    occurred_on: todayKST(), kind: 'A', status: '결정대기', ...preset,
  };
  document.getElementById('insight-modal-title').textContent = id ? '인사이트 수정' : '인사이트 등록';

  const form = document.getElementById('insight-form');
  form.innerHTML = String(html`${INSIGHT_FIELDS.map(f => {
    const v = I[f.k] != null ? I[f.k] : '';
    let inp;
    if (f.type === 'select') {
      inp = html`<select data-k="${f.k}">${f.opts.map(o =>
        html`<option value="${o}"${String(v) === o ? raw(' selected') : ''}>${f.optLabels?.[o] || o}</option>`)}</select>`;
    } else if (f.type === 'area') {
      inp = html`<textarea data-k="${f.k}" rows="2">${String(v)}</textarea>`;
    } else {
      const t = f.type === 'date' ? 'date' : (f.type === 'num' ? 'number' : 'text');
      inp = html`<input type="${t}"${f.type === 'num' ? raw(' step="any"') : ''} data-k="${f.k}" value="${String(v)}">`;
    }
    return html`<label class="${f.star ? 'star' : ''}">${f.label}${inp}
      ${f.hint ? html`<span class="hint">${f.hint}</span>` : ''}</label>`;
  })}
  <label>탐지 규칙
    <select data-k="__rule">${INSIGHT_RULES.map(r =>
      html`<option value="${r.code}"${(I.trigger?.rule_code || '') === r.code ? raw(' selected') : ''}>${r.label}</option>`)}</select>
    <span class="hint">안 붙이면 후보가 뜨지 않을 뿐, 기록은 남는다</span>
  </label>`);

  document.getElementById('insight-modal').classList.remove('hidden');
}
function closeInsightForm() {
  document.getElementById('insight-modal').classList.add('hidden');
  _insightEditId = null;
}

async function saveInsightForm() {
  if (blockIfOffline('인사이트 저장')) return;
  const form = document.getElementById('insight-form');
  const obj = {};
  let ruleCode = '';
  form.querySelectorAll('[data-k]').forEach(el => {
    const k = el.dataset.k;
    if (k === '__rule') { ruleCode = el.value; return; }
    const f = INSIGHT_FIELDS.find(x => x.k === k);
    let val = el.value;
    if (f.type === 'num') val = (val === '' ? null : Number(val));
    else val = (val || '').trim();
    obj[k] = val === '' ? null : val;
  });

  /* ⚠ DB CHECK 가 막지만, 여기서 먼저 막아야 사람이 이유를 안다.
     "행동과 기한이 없으면 인사이트가 아니다" 는 설계 규칙이지 입력 실수가 아니다. */
  const missing = ['occurred_on','title','observation','action','owner','due']
    .filter(k => !obj[k]);
  if (missing.length) {
    alert('다음이 비었습니다:\n' +
          missing.map(k => '· ' + (INSIGHT_FIELDS.find(f => f.k === k)?.label || k)).join('\n') +
          '\n\n행동과 기한이 없으면 인사이트로 등록되지 않습니다.');
    return;
  }

  obj.author_email = currentUserEmail;
  const editing = _insightEditId;

  let id = editing;
  if (editing) {
    delete obj.author_email;                       // 작성자는 바뀌지 않는다
    const { error } = await _supa.from('insight').update(obj).eq('id', editing);
    if (error) { alert('저장 실패: ' + (error.message || error)); return; }
  } else {
    const { data, error } = await _supa.from('insight').insert(obj).select('id').single();
    if (error) { alert('저장 실패: ' + (error.message || error)); return; }
    id = data.id;
  }

  /* 트리거는 통째로 갈아끼운다 — 한 인사이트에 규칙 하나(1단계) */
  await _supa.from('insight_trigger').delete().eq('insight_id', id);
  if (ruleCode) {
    const r = INSIGHT_RULES.find(x => x.code === ruleCode);
    const { error } = await _supa.from('insight_trigger').insert({
      insight_id: id, rule_code: ruleCode, target_type: r.target, params: {}, enabled: true,
    });
    if (error) console.warn('[insight] 트리거 저장 실패:', error.message);
  }

  closeInsightForm();
  try { logAudit('data_modify', `인사이트 ${editing ? '수정' : '등록'}: ${obj.title}`); } catch (e) {}
  showToast(`인사이트를 ${editing ? '수정' : '등록'}했습니다`, 'green');
  await renderInsightPanel();
}

/* 퇴역 — 지우지 않는다. '효과 없음'으로 끝난 것도 남아야 같은 길을 또 가지 않는다. */
async function retireInsight(id, on) {
  const { error } = await _supa.from('insight')
    .update({ retired_at: on ? new Date().toISOString() : null }).eq('id', id);
  if (error) { alert('실패: ' + (error.message || error)); return; }
  showToast(on ? '퇴역시켰습니다 · 후보로 더 이상 뜨지 않습니다' : '되살렸습니다', 'green');
  await renderInsightPanel();
}

/* 카드에서 끈 규칙을 여기서 다시 켠다 — 끈 뒤 되돌릴 자리가 없으면 아무도 끄지 않는다 */
async function toggleInsightRule(id, ruleCode, on) {
  const { error } = await _supa.from('insight_trigger')
    .update({ enabled: !!on }).eq('insight_id', id).eq('rule_code', ruleCode);
  if (error) { alert('실패: ' + (error.message || error)); return; }
  showToast(`규칙 ${ruleCode} 을 ${on ? '켰' : '껐'}습니다`, 'green');
  await renderInsightPanel();
}


/* ══ ⑤ 연결 ═══════════════════════════════════════════════════════════════
 * 탭 클릭 핸들러에 한 줄:
 *     if (tab === 'insight') renderInsightPanel();
 *
 * 부팅 시:
 *     initReuseCards();          // 카드 클릭 위임(한 번만)
 *
 * 대출·AR 탭에도:
 *     if (tab === 'loan') renderReuseCards('loan');
 *     if (tab === 'ar')   renderReuseCards('ar');
 *
 * ⚠ renderAll() 에 넣지 말 것 — 저장·적재마다 돈다.
 * ══ */
