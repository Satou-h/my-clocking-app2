-- 振替休日出勤を半日でも設定できるようにする
-- ・勤怠の種別に「午前振休」（am_transfer_holiday：午前を振替休日にして午後に勤務）と
--   「午後振休」（pm_transfer_holiday：午後を振替休日にして午前に勤務）を足す
-- ・振替休日出勤の行に、次の2列を足す
--     transfer_date2     … 振替休日を半日ずつ2回に分けて取るときの2回目の日付（1回目はこれまでどおり transfer_date）
--     transfer_half_work … 振替休日出勤が半日のとき true（振替休日 transfer_date も半日になる）
-- ・既存の行は transfer_date2 = null、transfer_half_work = false（これまでの「1日出勤・振替休日1日」）になる。
--   行の書き込みではないので、提出済みの月の行にも影響しない
-- ・以前の版のアプリはこの2列を読み書きせず、新しい種別も作らないので、この SQL を先に当てても以前の版はそのまま動く

alter table public.attendance_records drop constraint if exists attendance_records_type_check;
alter table public.attendance_records add constraint attendance_records_type_check check (type = any (array[
  'work', 'paid_leave', 'planned_paid_leave', 'holiday', 'absence', 'am_leave', 'pm_leave',
  'scheduled_holiday_work', 'legal_holiday_work', 'transfer_holiday_work', 'transfer_holiday',
  'am_transfer_holiday', 'pm_transfer_holiday'
]));

alter table public.attendance_records
  add column if not exists transfer_date2 date,
  add column if not exists transfer_half_work boolean not null default false;
