-- 経費精算書を作れるようにする（申請ごとに1枚。休暇申請書と同じく、申請日の月の書類として提出・確認・承認する）
-- ・expense_applications: 1行が経費精算書1枚。明細（items）は購入日・品名・支払先・金額・事由で、様式どおり最大6行
--   receipts は領収書の写真（Storage の expense-receipts バケットのパス）の一覧
-- ・提出の単位は monthly_submissions の doc = 'expense'（申請日の年月）。書き込みの制限・リーダー・管理者の修正・
--   修正の記録は、交通費と同じ関数（doc_date_is_open / doc_date_is_reviewable / record_review_edit）を使う
-- ・領収書の写真: 非公開のバケット expense-receipts に「持ち主の user_id/申請書の id/ファイル名.jpg」で置く
--   読めるのは、データを見られる人（本人・上長・管理者。private.can_view）
--   置く・消すことができるのは、本人とリーダー・管理者（private.can_review）で、その写真を付けている申請書が
--   締められていない（本人は未提出・差し戻し、リーダー・管理者は確認済み・承認済みでない）とき
-- ・以前の版のアプリはこの表・バケットを使わないので、この SQL を先に当てても以前の版はそのまま動く

-- ── 経費精算書 ─────────────────────────────────────────────────────────

create table public.expense_applications (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  application_date date not null,
  name             text not null default '',
  items            jsonb not null default '[]'::jsonb
    check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) <= 6),
  notes            text not null default '',
  receipts         jsonb not null default '[]'::jsonb check (jsonb_typeof(receipts) = 'array'),
  updated_at       timestamptz not null default now()
);

create index expense_applications_user_date_idx on public.expense_applications (user_id, application_date);

alter table public.expense_applications enable row level security;

revoke all on table public.expense_applications from anon;
grant select, insert, update, delete on table public.expense_applications to authenticated;

create policy expense_select on public.expense_applications for select to authenticated
  using (private.can_view(user_id));
create policy expense_insert on public.expense_applications for insert to authenticated
  with check ((user_id = (select auth.uid())) and private.doc_date_is_open(user_id, application_date, 'expense'));
create policy expense_update on public.expense_applications for update to authenticated
  using ((user_id = (select auth.uid())) and private.doc_date_is_open(user_id, application_date, 'expense'))
  with check ((user_id = (select auth.uid())) and private.doc_date_is_open(user_id, application_date, 'expense'));
create policy expense_delete on public.expense_applications for delete to authenticated
  using ((user_id = (select auth.uid())) and private.doc_date_is_open(user_id, application_date, 'expense'));

create policy expense_insert_reviewer on public.expense_applications for insert to authenticated
  with check (private.doc_date_is_reviewable(user_id, application_date, 'expense'));
create policy expense_update_reviewer on public.expense_applications for update to authenticated
  using (private.doc_date_is_reviewable(user_id, application_date, 'expense'))
  with check (private.doc_date_is_reviewable(user_id, application_date, 'expense'));
create policy expense_delete_reviewer on public.expense_applications for delete to authenticated
  using (private.doc_date_is_reviewable(user_id, application_date, 'expense'));

create trigger set_updated_at before update on public.expense_applications
  for each row execute function private.set_updated_at();
create trigger record_review_edit after insert or update or delete on public.expense_applications
  for each row execute function private.record_review_edit();

-- ── 提出できる書類に経費精算書を足す ─────────────────────────────────────

alter table public.monthly_submissions drop constraint monthly_submissions_doc_check;
alter table public.monthly_submissions add constraint monthly_submissions_doc_check
  check (doc in ('attendance', 'transport', 'leave', 'lateEarly', 'expense', 'workReport', 'skillSheet', 'workHistory'));

create or replace function private.valid_docs(p_docs text[])
returns text[]
language plpgsql immutable
set search_path = ''
as $$
declare
  v_docs text[];
begin
  select array_agg(distinct d) into v_docs from unnest(coalesce(p_docs, '{}')) as d;
  if v_docs is null then
    raise exception '書類を選んでください';
  end if;
  if exists (
    select 1 from unnest(v_docs) as d
    where d is null or d not in ('attendance', 'transport', 'leave', 'lateEarly', 'expense', 'workReport', 'skillSheet', 'workHistory')
  ) then
    raise exception '書類の指定が正しくありません';
  end if;
  return v_docs;
end;
$$;

-- 行が含まれる書類と年月（修正の記録に使う。経費精算書は申請日の月）
create or replace function private.row_periods(tbl text, r jsonb)
returns table (doc text, y integer, m integer)
language sql immutable
set search_path = ''
as $$
  select 'attendance', substr(r ->> 'work_date', 1, 4)::integer, substr(r ->> 'work_date', 6, 2)::integer
  where tbl = 'attendance_records' and r ? 'work_date'
  union all
  select 'attendance', (r ->> 'year')::integer, (r ->> 'month')::integer
  where tbl = 'paid_leave_settings' and r ? 'year'
  union all
  select 'transport', substr(r ->> 'trip_date', 1, 4)::integer, substr(r ->> 'trip_date', 6, 2)::integer
  where tbl = 'transport_records' and r ? 'trip_date'
  union all
  select 'lateEarly', substr(r ->> 'target_date', 1, 4)::integer, substr(r ->> 'target_date', 6, 2)::integer
  where tbl = 'late_early_applications' and r ? 'target_date'
  union all
  select 'expense', substr(r ->> 'application_date', 1, 4)::integer, substr(r ->> 'application_date', 6, 2)::integer
  where tbl = 'expense_applications' and r ? 'application_date'
  union all
  select 'workReport', (r ->> 'year')::integer, (r ->> 'month')::integer
  where tbl = 'work_reports' and r ? 'year'
  union all
  select 'leave',
    case when (e.value ->> 'date') ~ '^\d{4}-\d{2}-\d{2}$' then substr(e.value ->> 'date', 1, 4)::integer end,
    case when (e.value ->> 'date') ~ '^\d{4}-\d{2}-\d{2}$' then substr(e.value ->> 'date', 6, 2)::integer end
  from jsonb_array_elements(
    case when tbl = 'leave_applications' and jsonb_typeof(r -> 'date_entries') = 'array' then r -> 'date_entries' else '[]'::jsonb end
  ) as e(value);
$$;

-- ── 領収書の写真（Storage） ─────────────────────────────────────────────

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('expense-receipts', 'expense-receipts', false, 5242880, array['image/jpeg'])
on conflict (id) do nothing;

-- パスの先頭のフォルダ（持ち主の user_id）。UUID でなければ null
create function private.receipt_owner(p_name text)
returns uuid
language sql immutable
set search_path = ''
as $$
  select case
    when split_part(p_name, '/', 1) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then split_part(p_name, '/', 1)::uuid
  end;
$$;

-- 写真を置く・消すことができるか
-- ・持ち主本人か、持ち主のデータを修正できるリーダー・管理者であること
-- ・その写真のフォルダの申請書（2つ目のフォルダ）と、その写真を付けている申請書が、どれも締められていないこと
--   （まだ保存していない申請書の写真は、申請書の行がないので置ける）
create function private.receipt_is_writable(p_name text)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  with o as (
    select private.receipt_owner(p_name) as owner, split_part(p_name, '/', 2) as app
  )
  select o.owner is not null
    and (o.owner = (select auth.uid()) or private.can_review(o.owner))
    and not exists (
      select 1 from public.expense_applications a
      where a.user_id = o.owner
        and (a.id::text = o.app or a.receipts ? p_name)
        and not (
          (a.user_id = (select auth.uid()) and private.doc_date_is_open(a.user_id, a.application_date, 'expense'))
          or private.doc_date_is_reviewable(a.user_id, a.application_date, 'expense')
        )
    )
  from o;
$$;

revoke all on function private.receipt_owner(text) from public;
revoke all on function private.receipt_is_writable(text) from public;
grant execute on function private.receipt_owner(text) to authenticated;
grant execute on function private.receipt_is_writable(text) to authenticated;

create policy expense_receipts_select on storage.objects for select to authenticated
  using (
    bucket_id = 'expense-receipts'
    and private.receipt_owner(name) is not null
    and private.can_view(private.receipt_owner(name))
  );
create policy expense_receipts_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'expense-receipts' and private.receipt_is_writable(name));
create policy expense_receipts_delete on storage.objects for delete to authenticated
  using (bucket_id = 'expense-receipts' and private.receipt_is_writable(name));
