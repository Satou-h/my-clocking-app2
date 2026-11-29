-- 生年月日・入社日を管理者が「ユーザー管理」で登録できるようにする（スキル表の年齢・勤務年数を自動で出すため）
-- ・profiles.birth_date / hire_date: 管理者が Edge Function admin-update-member / admin-create-user で書き込む。
--   未設定は null。アプリ（本人の端末）からは書き込まない（cloudSync の PROFILE_WRITABLE に含めない）
-- ・読めるのは本人と、リーダー・管理者（profiles_select の private.can_view のまま）
-- ・admin_list_members を置き換え、2列も返す（返す列が変わるため作り直す。権限も付け直す）
-- ・以前の版のアプリはこれらの列を読まないので、この SQL を先に当てても以前の版はそのまま動く。
--   新しい版のアプリは birth_date / hire_date を読むため、この SQL を当ててから公開する

alter table public.profiles
  add column if not exists birth_date date,
  add column if not exists hire_date date;

drop function if exists public.admin_list_members();
create function public.admin_list_members()
returns table(
  user_id uuid, email text, role text, manager_id uuid,
  employee_id text, last_name text, full_name text, birth_date date, hire_date date,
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
           u.created_at, u.last_sign_in_at
    from public.org_members m
    join auth.users u on u.id = m.user_id
    left join public.profiles p on p.user_id = m.user_id
    order by u.created_at, m.user_id;
end;
$$;

revoke all on function public.admin_list_members() from public, anon;
grant execute on function public.admin_list_members() to authenticated, service_role;
