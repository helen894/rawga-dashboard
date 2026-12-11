/* ─────────────────────────────────────────────────────────────────────────
 * 인사이트 재사용 — 후보 카드 (2026-12-08) · 초안
 *
 * reuse-rules-phase1.js 와 짝이다. 그쪽이 '무엇을 제시할지', 이쪽이 '어떻게 보일지'.
 * index.html 에 붙인다 — html`` · raw() · escapeHtml() · showToast() 를 쓴다.
 *
 * 설계에서 옮겨 온 것
 *   · 버튼은 셋이다: 맞습니다 / 다른 건입니다 / 이 규칙 끄기.
 *     ⚠ 부정 버튼이 없으면 오탐이 영원히 반복된다. 끄기까지 있어야 사람이 포기하지 않는다.
 *   · 알림으로 보내지 않는다. 해당 화면 안에서만 뜬다.
 *   · A(적용)와 B(재발)는 생김새가 다르다 — B 는 '또 일어났습니다'이고 레버리지에 안 들어간다.
 *   · '효과 없음' 인사이트도 제시하되 경고를 붙인다.
 * ───────────────────────────────────────────────────────────────────────── */

/* ── 스타일 — <style> 블록에 넣는다 ───────────────────────────────────────
.reuse-wrap{display:flex;flex-direction:column;gap:10px;margin-bottom:14px;}
.reuse-card{border:1px solid var(--border);border-radius:10px;padding:13px 15px;background:var(--card);
            display:flex;flex-direction:column;gap:9px;}
.reuse-card.is-a{border-color:var(--brand-deep);}
.reuse-card .rc-top{display:flex;align-items:baseline;gap:9px;flex-wrap:wrap;}
.reuse-card .rc-kicker{font-size:13px;font-weight:700;}
.reuse-card .rc-score{margin-left:auto;font-family:var(--mono);font-size:11.5px;color:var(--text3);}
.reuse-card .rc-body{font-size:12.5px;line-height:19px;}
.reuse-card .rc-src{color:var(--text3);}
.reuse-card .rc-warn{color:var(--amber);font-weight:600;}
.reuse-card .rc-acts{display:flex;flex-wrap:wrap;gap:7px;border-top:1px solid var(--border2);padding-top:10px;}
.reuse-card button{min-height:34px;padding:0 12px;border-radius:6px;font-size:12.5px;cursor:pointer;}
.reuse-card .rc-yes{border:0;background:var(--brand-deep);color:#fff;font-weight:700;}
.reuse-card .rc-no,.reuse-card .rc-off{border:1px solid var(--border);background:var(--card2);color:var(--text2);}
.reuse-card .rc-off{color:var(--text3);}
.reuse-card[aria-busy="true"]{opacity:.55;pointer-events:none;}
.reuse-precision{font-size:11.5px;color:var(--text3);}
 ── */

/* ── 붙일 자리 — HTML 에 빈 칸 세 개만 둔다 ────────────────────────────────
   <div class="reuse-wrap" id="reuse-loan"></div>     → #panel-loan 의 .loan-head 바로 아래
   <div class="reuse-wrap" id="reuse-ar"></div>       → #panel-ar 의 #ar-add-form 바로 위
   <div class="reuse-wrap" id="reuse-insight"></div>  → 인사이트 로그 화면 상단
 ── */

const REUSE_MOUNTS = {
  loan   : { el: 'reuse-loan',    targetType: 'loan' },
  ar     : { el: 'reuse-ar',      targetType: 'ar'   },
  insight: { el: 'reuse-insight', targetType: null   },   // 전체
};

/* 같은 화면을 두 번 그리지 않게 — 탭 전환이 잦다 */
const _reuseBusy = new Set();

/* ── 카드 한 장 ─────────────────────────────────────────────────────────── */
function reuseCardHTML(c) {
  const isA = c.kind === 'A';
  /* data-* 로 키를 싣는다. 키에 | 와 한글이 섞이므로 반드시 escapeHtml 을 타야 한다
     (html`` 이 알아서 하지만, 직접 문자열을 만들 때 빠뜨리기 쉬운 자리다). */
  const head = isA
    ? html`<span class="rc-kicker">전에 본 패턴입니다</span>
           <span class="rc-score">유사도 ${c.score.toFixed(2)}</span>`
    : html`<span class="rc-kicker">또 일어났습니다 <span class="rc-src">· 재발</span></span>
           <span class="rc-score">${c.rejectedBefore ? '기각 ' + c.rejectedBefore + '회' : ''}</span>`;

  const warn = c.warnNoEffect
    ? html`<div class="rc-warn">⚠ 이 인사이트는 이전에 효과가 없었습니다 — 같은 행동을 또 할지 보고 정하십시오.</div>`
    : '';

  /* A: 적용/기각/끄기 · B: 적용 버튼이 없다. 재발은 '세는' 것이 아니라 '손보는' 것이다. */
  const acts = isA
    ? html`<button type="button" class="rc-yes" data-act="yes">맞습니다 — 적용</button>
           <button type="button" class="rc-no"  data-act="no">다른 건입니다</button>
           <button type="button" class="rc-off" data-act="off">이 규칙 끄기</button>`
    : html`<button type="button" class="rc-no"  data-act="plan">다른 행동 세우기</button>
           <button type="button" class="rc-off" data-act="no">그대로 둠</button>`;

  return html`<div class="reuse-card ${isA ? 'is-a' : ''}"
                   data-insight="${c.insight.id}"
                   data-ttype="${c.target_type}"
                   data-tkey="${c.target_key}"
                   data-rule="${c.rule_code}">
    <div class="rc-top">${head}</div>
    <div class="rc-body">
      <b>${c.label}</b><br>
      ${c.detail}<br>
      <span class="rc-src">↳ ${c.insight.title}</span>
    </div>
    ${warn}
    <div class="rc-acts">${acts}</div>
  </div>`;
}

/* ── 한 자리 그리기 ──────────────────────────────────────────────────────── */
async function renderReuseCards(where = 'insight') {
  const m = REUSE_MOUNTS[where];
  if (!m) return;
  const box = document.getElementById(m.el);
  if (!box) return;                       // 아직 자리를 안 만든 화면 — 조용히 넘어간다
  if (_reuseBusy.has(where)) return;
  _reuseBusy.add(where);

  try {
    const cands = await runReuseRules(m.targetType ? { targetType: m.targetType } : {});
    if (!cands.length) { box.innerHTML = ''; return; }

    let head = '';
    if (where === 'insight') {
      const p = await reusePrecision();
      head = p
        ? html`<div class="reuse-precision">후보 정확도
                 <b>${Math.round(p.rate * 100)}%</b>
                 <span>(제시 ${p.ok + p.no}건 중 ${p.ok}건 승인)</span>
                 ${p.rate < 0.6 ? raw(' · <b>60% 아래 — 임계를 올릴 때입니다</b>') : ''}
               </div>`
        : '';
    }

    box.innerHTML = String(html`${head}${cands.map(reuseCardHTML)}`);
  } catch (e) {
    console.warn('[reuse] 렌더 실패:', e?.message || e);
    box.innerHTML = '';                   // 화면이 깨지는 것보다 비는 게 낫다
  } finally {
    _reuseBusy.delete(where);
  }
}

/* ── 클릭 — 위임 한 곳에서 받는다 ─────────────────────────────────────────
 * 카드가 다시 그려져도 핸들러가 날아가지 않는다. 한 번만 등록한다. */
function initReuseCards() {
  if (document._reuseBound) return;
  document._reuseBound = true;

  document.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.reuse-card [data-act]');
    if (!btn) return;
    const card = btn.closest('.reuse-card');
    const act  = btn.dataset.act;
    const id   = card.dataset.insight;
    const tt   = card.dataset.ttype;
    const tk   = card.dataset.tkey;
    const rule = card.dataset.rule;
    const where = card.closest('.reuse-wrap')?.id?.replace('reuse-', '') || 'insight';

    /* 두 번 눌리는 걸 막는다 — 중복 upsert 는 유니크로 막히지만 토스트가 두 번 뜬다 */
    card.setAttribute('aria-busy', 'true');
    try {
      if (act === 'yes') {
        if (!(await approveReuse(id, tt, tk))) return;
        showToast('적용했습니다 · 재사용 +1', 'green');

      } else if (act === 'no' || act === 'plan') {
        if (!(await rejectReuse(id, tt, tk))) return;
        showToast(`${REUSE_MUTE_DAYS}일간 이 후보를 다시 올리지 않습니다`, 'green');
        if (act === 'plan') openInsightForm?.({ fromInsightId: id, targetType: tt, targetKey: tk });

      } else if (act === 'off') {
        if (!confirm(`규칙 ${rule} 을 끕니다.\n이 인사이트로는 더 이상 후보가 뜨지 않습니다.`)) return;
        const { error } = await _supa.from('insight_trigger')
          .update({ enabled: false }).eq('insight_id', id).eq('rule_code', rule);
        if (error) { alert('실패: ' + (error.message || error)); return; }
        try { logAudit('data_modify', `재사용 규칙 끔: ${rule} / ${id}`); } catch (e) {}
        showToast(`규칙 ${rule} 을 껐습니다 · 인사이트 로그에서 다시 켤 수 있습니다`, 'green');
      }
      await renderReuseCards(where);
    } finally {
      card.removeAttribute('aria-busy');
    }
  });
}

/* ── 어디서 부르나 ────────────────────────────────────────────────────────
 * 탭을 열 때마다 — 데이터가 바뀌었을 수 있다. 호출은 가볍다(select 3개 + 메모리 계산).
 *
 *   switchTab() 안, 패널을 보인 뒤:
 *     if (tab === 'loan')     renderReuseCards('loan');
 *     if (tab === 'ar')       renderReuseCards('ar');
 *     if (tab === 'insight')  renderReuseCards('insight');
 *
 *   부팅 시 한 번:  initReuseCards();
 *
 * ⚠ renderAll() 안에서 부르지 말 것. renderAll 은 저장·적재마다 여러 번 돌고,
 *   그때마다 select 3개가 나간다. 탭 진입과 명시적 새로고침에서만 부른다.
 * ───────────────────────────────────────────────────────────────────────── */

/* ── 남은 자리 하나 ───────────────────────────────────────────────────────
 * act === 'plan' 이 부르는 openInsightForm() 은 아직 없다 — 인사이트 작성 폼이다.
 * 1단계에서는 없어도 된다(옵셔널 체이닝으로 조용히 넘어간다). 인사이트 로그 화면을
 * 만들 때 같이 만들고, 그때 B 카드의 '다른 행동 세우기'가 실제로 이어진다.
 * ───────────────────────────────────────────────────────────────────────── */
