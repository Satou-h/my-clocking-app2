-- 管理だけで書類を提出しない人を「提出不要」にできるようにする（「メンバーの提出」の一覧を見やすくするため）
-- ・org_members.submission_exempt: 管理者が「ユーザー管理」で admin_set_submission_exempt を呼んで変える。初期値は false
--   （org_members はアプリから直接書き込めない。RLS は読み取りの policy だけ）
-- ・リーダー・管理者は org_members の全員の行を読めるので、「メンバーの提出」の一覧はこの列を見て提出不要の人を外す
-- ・ログイン・権限（役割）・本人の画面には関係しない。提出不要の人も書類を作って提出はできる
-- ・admin_list_members を置き換え、この列も返す（返す列が変わるため作り直す。権限も付け直す）
-- ・以前の版のアプリはこの列を読まないので、この SQL を先に当てても以前の版はそのまま動く

alter table public.org_members
  add column if not exists submission_exempt boolean not null default false;

create or replace function public.admin_set_submission_exempt(p_user uuid, p_exempt boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception '管理者だけが変更できます' using errcode = '42501';
  end if;
  if p_exempt is null then
    raise exception '提出不要の指定が正しくありません';
  end if;
  update public.org_members set submission_exempt = p_exempt where user_id = p_user;
  if not found then
    raise exception 'メンバーが見つかりません';
  end if;
end;
$$;

revoke all on function public.admin_set_submission_exempt(uuid, boolean) from public, anon;
grant execute on function public.admin_set_submission_exempt(uuid, boolean) to authenticated, service_role;

drop function if exists public.admin_list_members();
create function public.admin_list_members()
returns table(
  user_id uuid, email text, role text, manager_id uuid,
  employee_id text, last_name text, full_name text, birth_date date, hire_date date,
  submission_exempt boolean,
  created_at timestamptz, last_sign_in_at timestamptz
)
language plpgsql
stable security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if not private.is_admin() then
    raise exception '管理者だけが使えます' using errcode = '42501';
  end if;
  return query
    select m.user_id, u.email::text, m.role, m.manager_id,
           coalesce(p.employee_id, ''), coalesce(p.last_name, ''), coalesce(p.full_name, ''),
           p.birth_date, p.hire_date,
           m.submission_exempt,
           u.created_at, u.last_sign_in_at
    from public.org_members m
    join auth.users u on u.id = m.user_id
    left join public.profiles p on p.user_id = m.user_id
    order by u.created_at, m.user_id;
end;
$$;

revoke all on function public.admin_list_members() from public, anon;
grant execute on function public.admin_list_members() to authenticated, service_role;
