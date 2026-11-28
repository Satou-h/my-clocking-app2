-- リーダー・管理者がメンバーのデータを修正したら、提出の前後にかかわらず記録する（「修正の記録」の画面で見る）
-- ・記録するのは、本人以外（リーダー・管理者）が勤怠・有給残日数・交通費・休暇申請書・遅刻早退申請書・作業報告書・スキル表を
--   追加・変更・削除したとき。本人の保存と、ログインしていない処理（管理用の操作）は記録しない
-- ・記録するのは変更前と変更後の行（user_id・updated_at を除く）。中身が変わらない保存は記録しない
-- ・同じ人が同じ行を続けて直したとき（前の修正から10分以内で、その間にほかの人が変えていない）は1件にまとめる。
--   まとめた結果、元に戻っていたら（追加して消した・変えて戻した）記録を消す
-- ・見られるのは、本人（自分のデータへの修正）とリーダー・管理者（全員分）。アプリからは書き込み・変更・削除できない
-- ・提出済みの書類の提出の行に修正した人と日時を残す処理（modified_*。本人の提出画面に出る）は今までどおり

create table public.edit_logs (
  id          bigint generated always as identity primary key,
  -- データの持ち主（修正された人）
  user_id     uuid not null references auth.users(id) on delete cascade,
  -- 修正した人。名前は修正したときの氏名を残す（あとで氏名が変わったり、アカウントを消したりしても読めるように）
  editor_id   uuid references auth.users(id) on delete set null,
  editor_name text not null default '',
  table_name  text not null,
  -- 行を特定する値（id。年月で決まる表は「年-月」、スキル表は me）
  row_key     text not null,
  action      text not null check (action in ('insert', 'update', 'delete')),
  old_data    jsonb,
  new_data    jsonb,
  -- 行が含まれる書類の年月（'2026-11' の形。休暇申請書は取得日の月すべて。スキル表は空）
  months      text[] not null default '{}',
  -- 修正したときの書類の状況（'' = 未提出 / submitted = 提出済み / rejected = 差し戻し）
  doc_status  text not null default '' check (doc_status in ('', 'submitted', 'rejected')),
  created_at  timestamptz not null default now(),
  -- 最後に修正した日時（続けて直した分をまとめると進む）
  updated_at  timestamptz not null default now()
);

create index edit_logs_user_updated_idx on public.edit_logs (user_id, updated_at desc);
create index edit_logs_updated_idx on public.edit_logs (updated_at desc);
create index edit_logs_editor_row_idx on public.edit_logs (editor_id, user_id, table_name, row_key, updated_at desc);
create index edit_logs_months_idx on public.edit_logs using gin (months);

alter table public.edit_logs enable row level security;

create policy edit_logs_select on public.edit_logs for select to authenticated
  using (user_id = (select auth.uid()) or (select private.is_reviewer()));

-- 読むだけ（記録はトリガーだけが書く）
revoke all on table public.edit_logs from anon, authenticated;
grant select on table public.edit_logs to authenticated;

-- ── 修正したら記録する（これまでの提出の行への記録に、修正の記録を足す） ──────────

create or replace function private.record_review_edit()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid    uuid := auth.uid();
  v_target uuid;
  v_name   text;
  v_old    jsonb;
  v_new    jsonb;
  v_row    jsonb;
  v_key    text;
  v_months text[];
  v_status text;
  v_log    public.edit_logs%rowtype;
  v_action text;
begin
  if TG_OP = 'DELETE' then
    v_target := OLD.user_id;
  else
    v_target := NEW.user_id;
  end if;
  -- 本人の保存や、ログインしていない処理（管理用の操作）は記録しない
  if v_uid is null or v_target is null or v_uid = v_target then
    return null;
  end if;

  if TG_OP <> 'INSERT' then v_old := to_jsonb(OLD) - 'user_id' - 'updated_at'; end if;
  if TG_OP <> 'DELETE' then v_new := to_jsonb(NEW) - 'user_id' - 'updated_at'; end if;
  -- 中身が変わっていない保存は修正として扱わない
  if TG_OP = 'UPDATE' and v_old = v_new then
    return null;
  end if;

  select coalesce(nullif(trim(full_name), ''), nullif(trim(last_name), ''), '') into v_name
  from public.profiles where user_id = v_uid;
  v_name := coalesce(v_name, '');

  if TG_TABLE_NAME = 'skill_sheets' then
    -- スキル表は月ごとのデータではない。スキルシート・スキル一覧のどちらかが提出済みなら提出の行に記録する
    update public.monthly_submissions
    set modified_by = v_uid, modified_by_name = v_name, modified_at = now()
    where user_id = v_target and doc in ('skillSheet', 'workHistory') and status = 'submitted';

    v_key := 'me';
    v_months := '{}';
    select case
             when bool_or(s.status = 'submitted') then 'submitted'
             when bool_or(s.status = 'rejected') then 'rejected'
             else '' end
      into v_status
    from public.monthly_submissions s
    where s.user_id = v_target and s.doc in ('skillSheet', 'workHistory');
  else
    update public.monthly_submissions s
    set modified_by = v_uid, modified_by_name = v_name, modified_at = now()
    from (
      select * from private.row_periods(TG_TABLE_NAME, v_old)
      union
      select * from private.row_periods(TG_TABLE_NAME, v_new)
    ) as p
    where s.user_id = v_target and s.doc = p.doc and s.year = p.y and s.month = p.m and s.status = 'submitted';

    with p as (
      select * from private.row_periods(TG_TABLE_NAME, v_old)
      union
      select * from private.row_periods(TG_TABLE_NAME, v_new)
    )
    select
      coalesce(array_agg(distinct p.y::text || '-' || lpad(p.m::text, 2, '0'))
        filter (where p.y is not null and p.m is not null), '{}'),
      case
        when bool_or(s.status = 'submitted') then 'submitted'
        when bool_or(s.status = 'rejected') then 'rejected'
        else '' end
      into v_months, v_status
    from p
    left join public.monthly_submissions s
      on s.user_id = v_target and s.doc = p.doc and s.year = p.y and s.month = p.m;

    v_row := coalesce(v_new, v_old);
    if v_row ? 'id' then
      v_key := v_row ->> 'id';
    else
      v_key := concat(v_row ->> 'year', '-', v_row ->> 'month');
    end if;
  end if;
  v_status := coalesce(v_status, '');

  -- 同じ人が同じ行を続けて直していたら、その記録にまとめる
  -- （前の記録の変更後と今回の変更前が同じ＝間にほかの人が変えていないときだけ）
  select * into v_log
  from public.edit_logs l
  where l.editor_id = v_uid and l.user_id = v_target and l.table_name = TG_TABLE_NAME and l.row_key = v_key
    and l.updated_at > now() - interval '10 minutes'
  order by l.updated_at desc, l.id desc
  limit 1
  for update;

  if found and v_log.new_data is not distinct from v_old then
    v_action := case
      when v_log.old_data is null and v_new is null then null
      when v_log.old_data is null then 'insert'
      when v_new is null then 'delete'
      else 'update' end;
    if v_action is null or (v_action = 'update' and v_log.old_data = v_new) then
      -- 追加して消した・変えて元に戻した: 何も変わっていないので記録を残さない
      delete from public.edit_logs where id = v_log.id;
    else
      update public.edit_logs
      set action = v_action,
          new_data = v_new,
          months = array(select distinct m from unnest(v_log.months || v_months) as m order by m),
          doc_status = v_status,
          editor_name = v_name,
          updated_at = now()
      where id = v_log.id;
    end if;
  else
    insert into public.edit_logs
      (user_id, editor_id, editor_name, table_name, row_key, action, old_data, new_data, months, doc_status)
    values
      (v_target, v_uid, v_name, TG_TABLE_NAME, v_key, lower(TG_OP), v_old, v_new,
       array(select distinct m from unnest(v_months) as m order by m), v_status);
  end if;
  return null;
end;
$$;

revoke all on function private.record_review_edit() from public;
