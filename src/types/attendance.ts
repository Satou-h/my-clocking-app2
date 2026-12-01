export type AttendanceType = 'work' | 'paid_leave' | 'planned_paid_leave' | 'holiday' | 'absence' | 'am_leave' | 'pm_leave' | 'scheduled_holiday_work' | 'legal_holiday_work'
  | 'transfer_holiday_work' | 'transfer_holiday' | 'am_transfer_holiday' | 'pm_transfer_holiday';

// 勤務区分: 現場（客先）か自社への帰社か。午前帰社・午後帰社は切替時刻で現場と自社の時間を分ける
export type WorkLocation = 'site' | 'kisha' | 'am_kisha' | 'pm_kisha';

export const WORK_LOCATION_LABELS: Record<WorkLocation, string> = {
  site: '現場',
  kisha: '終日帰社',
  am_kisha: '午前帰社',
  pm_kisha: '午後帰社',
};

export interface AttendanceRecord {
  id: string;
  date: string;
  type: AttendanceType;
  clockIn?: string;
  clockOut?: string;
  breakMinutes?: number;
  notes?: string;
  customStartTime?: string;
  customEndTime?: string;
  // 在宅勤務・徒歩圏内など、その日は交通費が発生しない場合に立てるフラグ
  noTransport?: boolean;
  // 在宅勤務の日に立てるフラグ（備考の先頭に「在宅」が入る）。交通費の要否は noTransport だけで判定し、こちらは見ない。
  // isRemote は以前 noTransport の旧名として使っていたため別の名前にしている
  workFromHome?: boolean;
  // 勤務区分（未設定は現場）。帰社した時間は検算の現場総勤務時間に含まない
  workLocation?: WorkLocation;
  // 午前帰社・午後帰社の場合の現場⇔自社の切替時刻（HH:MM）
  kishaSwitchTime?: string;
  // 旧形式の帰社日フラグ（workLocation 導入前のデータ。true は終日帰社として扱う）
  isKishaDay?: boolean;
  // 振替休日出勤の場合、代わりに休む振替休日の日付（YYYY-MM-DD）
  transferDate?: string;
  // 振替休日出勤で、振替休日を半日ずつ2回に分けて取る場合の2回目の日付（YYYY-MM-DD）。
  // このときは transferDate・transferDate2 とも半日の振替休日（午前振休・午後振休）
  transferDate2?: string;
  // 振替休日出勤が半日の場合に立てるフラグ。振替休日（transferDate）も半日になる
  transferHalfWork?: boolean;
}

// 月度ごとの有給設定。totalDays はその月の月初時点の有給残日数。
// month が無いデータ（旧形式の年度設定）はその年の1月の設定として扱う。
export interface PaidLeaveSettings {
  year: number;
  month?: number;
  totalDays: number;
}

export interface WorkSettings {
  standardStartTime: string;
  standardEndTime: string;
}

export const DEFAULT_WORK_SETTINGS: WorkSettings = {
  standardStartTime: '09:00',
  standardEndTime: '18:00',
};

export const ATTENDANCE_TYPE_LABELS: Record<AttendanceType, string> = {
  work: '出勤',
  paid_leave: '有給休暇',
  planned_paid_leave: '計画有給',
  holiday: '休日',
  absence: '欠勤',
  am_leave: '午前休',
  pm_leave: '午後休',
  scheduled_holiday_work: '所定休日出勤',
  legal_holiday_work: '法定休日出勤',
  transfer_holiday_work: '振替休日出勤',
  transfer_holiday: '振替休日',
  am_transfer_holiday: '午前振休',
  pm_transfer_holiday: '午後振休',
};

// 半日休み、残りの半日は働く区分（午前休・午後休・午前振休・午後振休）。出退勤の時刻を入れ、遅刻・早退は見ない
export const HALF_DAY_OFF_TYPES: ReadonlySet<AttendanceType> = new Set<AttendanceType>([
  'am_leave', 'pm_leave', 'am_transfer_holiday', 'pm_transfer_holiday',
]);
// 半日の振替休日（午前振休・午後振休）
export const HALF_TRANSFER_HOLIDAY_TYPES: ReadonlySet<AttendanceType> = new Set<AttendanceType>([
  'am_transfer_holiday', 'pm_transfer_holiday',
]);
// 振替休日（1日・半日）
export const TRANSFER_HOLIDAY_TYPES: ReadonlySet<AttendanceType> = new Set<AttendanceType>([
  'transfer_holiday', ...HALF_TRANSFER_HOLIDAY_TYPES,
]);

// 振替休日出勤の振替休日の取り方
// full: 1日出勤 → 振替休日を1日 / split: 1日出勤 → 半日の振替休日を2回 / half: 半日出勤 → 半日の振替休日を1回
export type TransferMode = 'full' | 'split' | 'half';

export function transferModeOf(r: Pick<AttendanceRecord, 'transferDate2' | 'transferHalfWork'>): TransferMode {
  if (r.transferHalfWork) return 'half';
  return r.transferDate2 ? 'split' : 'full';
}

// 遅刻・早退を見ない日（半日休みの日と、半日の振替休日出勤）
export function skipsLateEarly(r: Pick<AttendanceRecord, 'type' | 'transferHalfWork'>): boolean {
  return HALF_DAY_OFF_TYPES.has(r.type) || (r.type === 'transfer_holiday_work' && !!r.transferHalfWork);
}
