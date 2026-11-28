-- リーダー・管理者が、メンバーがまだ提出していない書類も修正できるようにする
-- ・これまで: 修正できるのは提出済み（確認前）の書類だけ
-- ・これから: 確認済み・承認済みの書類以外（未提出・差し戻し・提出済み）を修正できる
--   確認済み・承認済みの書類は、これまでどおり修正できない（「確認を取り消す」と修正できる）
-- ・スキル表（月ごとの書類ではなく、本人はいつでも変更できる）は、いつでも修正できる
-- ・自分の書類は、これまでどおり対象外（private.can_review が本人を除く）
-- ・修正した人と日時の記録（monthly_submissions.modified_*）は、これまでどおり提出済みの書類にだけ付ける
--   （未提出の書類には提出の行がないため記録しない。トリガー record_review_edit は変えない）
-- ・書き込みのポリシー（*_reviewer）はこれらの関数を呼んでいるので、関数の中身だけを置き換える
--   （create or replace なので、実行権限はそのまま残る）
-- 注意: 未提出の書類は本人も変更できるため、本人とリーダー・管理者が同じ行を同時に直すと、
--       後から保存した内容になる

-- 月ごとの書類: 確認済み・承認済みでなければ修正できる
create or replace function private.doc_is_reviewable(target uuid, y integer, m integer, d text)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select private.can_review(target) and not exists (
    select 1 from public.monthly_submissions s
    where s.user_id = target and s.year = y and s.month = m and s.doc = d
      and s.status in ('confirmed', 'approved')
  );
$$;

-- 休暇申請書（取得日が月をまたぐことがある）: 確認済み・承認済みの月の日を含まなければ修正できる
create or replace function private.leave_is_reviewable(target uuid, entries jsonb)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  with months as (
    select distinct
      case when (e.value ->> 'date') ~ '^\d{4}-\d{2}-\d{2}$' then substr(e.value ->> 'date', 1, 4)::integer end as y,
      case when (e.value ->> 'date') ~ '^\d{4}-\d{2}-\d{2}$' then substr(e.value ->> 'date', 6, 2)::integer end as m
    from jsonb_array_elements(case when jsonb_typeof(entries) = 'array' then entries else '[]'::jsonb end) as e(value)
  )
  select private.can_review(target)
    and not exists (
      select 1 from months join public.monthly_submissions s
        on s.user_id = target and s.doc = 'leave' and s.year = months.y and s.month = months.m
       and s.status in ('confirmed', 'approved')
    );
$$;

-- スキル表: 本人と同じく、提出の状況によらず修正できる
create or replace function private.skill_is_reviewable(target uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select private.can_review(target);
$$;
