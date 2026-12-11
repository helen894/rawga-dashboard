-- 인사이트 로그 · 재사용 탐지 1단계 (2026-12-08)
--
-- 왜 만드는가
--   대표님 요청: "숫자를 수렴·기록·전달하는 것도 중요하지만 그 안에서 나온 인사이트가 더 중요한
--   자산이고, 그 자산의 레버리지는 다음 행동/전략으로 이어지게끔." 지금 인사이트는 주간 리포트
--   메일 본문에만 있고(email_log 는 메타데이터만 저장한다) 어디에도 쌓이지 않는다.
--
-- 왜 전용 테이블인가
--   ① cf_data 에 얹으면 안 된다 — 단일 행 JSONB 라 적재 Edge 가 덮어쓴다(cf_notes 와 같은 이유).
--   ② cat_data 키 하나에 몰면 동시 편집이 깨진다 — 키 단위 낙관적 잠금.
--   ③ 인사이트는 행 단위로 상태가 바뀌고(결정대기→행동중→효과확인) 재사용이 행으로 쌓인다.
--
-- 설계에서 옮겨 온 규칙 셋
--   ⓐ 행동과 기한이 없으면 인사이트가 아니다  → insight 에 CHECK 제약으로 박는다.
--   ⓑ 재사용 횟수는 '사람이 맞다고 누른 횟수'다 → insight_use.approved 를 세고, 시스템은 못 쓴다.
--   ⓒ 같은 대상 × 같은 인사이트는 한 번만 센다  → UNIQUE (insight_id, target_type, target_key).
--
-- 범위 밖(2단계 이후): 지문 유사도, 임계 자동 조정, 알림 발송, 예정↔실제 대사 기반 규칙.
--
-- ⚠ 대출의 '연장 심사 주수 / 신규 심사 주수'는 loan_data(JSONB 블롭) 안의 필드라 여기 없다.
--   R1 이 그 값을 읽는다. 기본값 연장 6주 · 신규 12주, 대출별 덮어쓰기.

-- ── ① 인사이트 — 자산 본체 ──────────────────────────────────────────────────
create table if not exists public.insight (
  id             uuid        primary key default gen_random_uuid(),
  occurred_on    date        not null,                 -- 관찰된 날(등록일 아님)

  title          text        not null,                 -- 해석 한 줄. 목록에 이게 보인다
  observation    text        not null,                 -- 보이는 것(자동으로 채워질 수 있음)
  reason         text,                                 -- 왜 그런가(사람)
  action         text        not null,                 -- 그래서 무엇을 하나
  owner          text        not null,                 -- 담당
  due            date        not null,                 -- 기한

  -- A = 적용 재사용(같은 규칙을 다른 대상에) · B = 재발 감지(같은 문제가 또)
  -- ⚠ 둘을 한 숫자로 세면 고쳐지지 않는 문제가 자산으로 보인다. B 는 레버리지에서 뺀다.
  kind           text        not null default 'A' check (kind in ('A','B')),

  status         text        not null default '결정대기'
                   check (status in ('결정대기','행동중','효과확인','효과없음','보류')),

  metric         text,                                 -- 효과지표: 저점 / 커버리지 / 예측오차 …
  metric_before  numeric,
  metric_after   numeric,

  source         text,                                 -- 어디서 나왔나: 주간리포트 / 적중도분석 / 대사 …
  author_email   text        not null,
  retired_at     timestamptz,                          -- 더 이상 후보로 제시하지 않음(기록은 남김)
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  -- ⓐ 행동과 기한이 없으면 등록되지 않는다. 형식만 채운 문장이 쌓이는 걸 DB 가 막는다.
  constraint insight_action_required check (length(btrim(action)) > 0),
  constraint insight_title_required  check (length(btrim(title))  > 0)
);

create index if not exists insight_status_idx   on public.insight (status, occurred_on desc);
create index if not exists insight_occurred_idx on public.insight (occurred_on desc);

create or replace function public.insight_touch()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists insight_touch on public.insight;
create trigger insight_touch before update on public.insight
  for each row execute function public.insight_touch();


-- ── ② 탐지 규칙 바인딩 ──────────────────────────────────────────────────────
-- 1단계는 결정론적 규칙 4개만. 유사도 계산 없음.
--   R1 결정 기한 임박   loan  params {"warn_days":30}
--   R2 회수일 공란      ar    params {"min_amount":10000000}
--   R3 만기 집중        loan  params {"per_quarter":2,"min_sum":500000000}
--   R4 안전선 하회 지속 cf    params {"weeks":3}        ← 유일한 B 타입
create table if not exists public.insight_trigger (
  id           uuid        primary key default gen_random_uuid(),
  insight_id   uuid        not null references public.insight(id) on delete cascade,
  rule_code    text        not null check (rule_code in ('R1','R2','R3','R4')),
  target_type  text        not null check (target_type in ('loan','ar','cf','card','team','account')),
  params       jsonb       not null default '{}'::jsonb,
  enabled      boolean     not null default true,      -- 카드의 '이 규칙 끄기' 버튼
  created_at   timestamptz not null default now(),
  unique (insight_id, rule_code)
);

create index if not exists insight_trigger_rule_idx
  on public.insight_trigger (rule_code) where enabled;


-- ── ③ 적용·기각 이력 — 레버리지가 세어지는 곳 ──────────────────────────────
-- 한 행 = (인사이트 × 대상) 한 쌍. target_key 는 대상의 안정적인 키를 쓴다.
--   loan → loan_data 행의 id   ar → 거래처 키   cf → 'YYYY-Www'   card → 카드코드
--
-- 기각해도 행을 지우지 않는다. 지우면 30일 침묵과 '기각 3회면 임계 상향'의 근거가 사라진다.
create table if not exists public.insight_use (
  id               uuid        primary key default gen_random_uuid(),
  insight_id       uuid        not null references public.insight(id) on delete cascade,
  target_type      text        not null,
  target_key       text        not null,

  approved         boolean     not null default false, -- ⓑ 사람이 '맞습니다'를 누른 것만 true
  approved_at      timestamptz,
  decided_by       text        not null,

  rejected_count   integer     not null default 0,     -- '다른 건입니다' 누적
  last_rejected_at timestamptz,

  metric_after     numeric,                            -- 적용 후 효과(있으면)
  note             text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),

  -- ⓒ 같은 대상에 같은 인사이트를 두 번 세지 않는다. 레버리지 숫자가 부푸는 걸 DB 가 막는다.
  unique (insight_id, target_type, target_key),
  constraint insight_use_approved_time
    check ((approved and approved_at is not null) or (not approved))
);

create index if not exists insight_use_insight_idx  on public.insight_use (insight_id);
create index if not exists insight_use_approved_idx on public.insight_use (insight_id) where approved;
-- 30일 침묵 질의용
create index if not exists insight_use_rejected_idx on public.insight_use (last_rejected_at)
  where not approved;

drop trigger if exists insight_use_touch on public.insight_use;
create trigger insight_use_touch before update on public.insight_use
  for each row execute function public.insight_touch();


-- ── ④ 집계 뷰 ───────────────────────────────────────────────────────────────
-- 인사이트별 재사용 횟수. 화면의 '재사용' 열이 이걸 읽는다.
create or replace view public.insight_reuse as
select
  i.id                                             as insight_id,
  i.title,
  i.kind,
  i.status,
  count(u.*) filter (where u.approved)             as reuse_count,
  coalesce(sum(u.rejected_count), 0)               as rejected_total,
  max(u.approved_at)                               as last_used_at
from public.insight i
left join public.insight_use u on u.insight_id = i.id
group by i.id, i.title, i.kind, i.status;

-- 로그 상단 3칸 + 후보 정확도. B(재발)는 레버리지에서 뺀다.
create or replace view public.insight_summary as
select
  count(*)                                                      as insight_total,
  count(*) filter (where status <> '보류')                      as acted_total,
  coalesce((select count(*) from public.insight_use u
            join public.insight i2 on i2.id = u.insight_id
            where u.approved and i2.kind = 'A'), 0)             as reuse_total,
  coalesce((select sum(rejected_count) from public.insight_use), 0) as rejected_total
from public.insight;


-- ── RLS ────────────────────────────────────────────────────────────────────
-- ⚠ anon 에는 아무 권한도 주지 않는다. publishable 키가 index.html 에 박혀 공개 배포된다.
--   (email_log 가 지금 anon 에 열려 있다 — 별도 점검 대상이다. 여기서 같은 실수를 반복하지 않는다.)
--
-- cf_notes 와 다른 점: 인사이트는 공용 자산이라 **작성자만 고치게 하지 않는다.**
--   상태를 바꾸는 사람이 작성자가 아닌 경우가 정상이다(대표 결정, 팀장 효과 판정).
--   다만 '누가 눌렀나'는 남겨야 하므로 insert 시 본인 이메일을 강제한다.
alter table public.insight         enable row level security;
alter table public.insight_trigger enable row level security;
alter table public.insight_use     enable row level security;

drop policy if exists insight_select on public.insight;
create policy insight_select on public.insight
  for select to authenticated using (true);

drop policy if exists insight_insert on public.insight;
create policy insight_insert on public.insight
  for insert to authenticated
  with check (author_email = auth.jwt() ->> 'email');

drop policy if exists insight_update on public.insight;
create policy insight_update on public.insight
  for update to authenticated using (true) with check (true);

-- 지우지 않는다. 더 이상 안 쓸 인사이트는 retired_at 을 찍는다
-- ('효과 없음'으로 끝난 건도 남겨야 같은 길을 또 가지 않는다).
drop policy if exists insight_delete on public.insight;

drop policy if exists insight_trigger_select on public.insight_trigger;
create policy insight_trigger_select on public.insight_trigger
  for select to authenticated using (true);

drop policy if exists insight_trigger_write on public.insight_trigger;
create policy insight_trigger_write on public.insight_trigger
  for all to authenticated using (true) with check (true);

drop policy if exists insight_use_select on public.insight_use;
create policy insight_use_select on public.insight_use
  for select to authenticated using (true);

-- ⓑ 승인/기각은 본인 이름으로만. 재사용 횟수가 보고되는 숫자라 서명이 있어야 한다.
drop policy if exists insight_use_insert on public.insight_use;
create policy insight_use_insert on public.insight_use
  for insert to authenticated
  with check (decided_by = auth.jwt() ->> 'email');

drop policy if exists insight_use_update on public.insight_use;
create policy insight_use_update on public.insight_use
  for update to authenticated
  using (true)
  with check (decided_by = auth.jwt() ->> 'email');

drop policy if exists insight_use_delete on public.insight_use;


-- ── 시드(선택) — R1 이 바로 돌아가는지 보려면 주석을 풀고 이메일만 바꾼다 ──
-- insert into public.insight
--   (occurred_on, title, observation, reason, action, owner, due, kind, status, metric, source, author_email)
-- values
--   ('2026-12-08',
--    '결정 기한은 만기가 아니라 심사 기간이 정한다',
--    '만기는 D-97 인데 실제 결정 기한은 D-52 다',
--    '연장 심사 4~6주 · 신규 심사 8~12주가 앞에 붙는다',
--    '전 대출에 결정 기한 자동 계산을 붙인다',
--    '재무', '2026-12-19', 'A', '행동중', '결정기한', '적중도분석', 'helen@rawga.com')
-- returning id;
--
-- insert into public.insight_trigger (insight_id, rule_code, target_type, params)
-- values (:insight_id, 'R1', 'loan', '{"warn_days":30}'::jsonb);


-- ── 확인 ────────────────────────────────────────────────────────────────────
--   select * from public.insight_summary;
--   select * from public.insight_reuse order by reuse_count desc;
--   select tablename, policyname, cmd, roles from pg_policies
--     where tablename in ('insight','insight_trigger','insight_use') order by tablename, cmd;
--   -- anon 에 아무것도 열려 있지 않은지:
--   select tablename, policyname, roles from pg_policies
--     where tablename like 'insight%' and 'anon' = any(roles);   -- 0건이어야 한다
--   -- 30일 침묵 대상:
--   select insight_id, target_key, last_rejected_at from public.insight_use
--     where not approved and last_rejected_at > now() - interval '30 days';
