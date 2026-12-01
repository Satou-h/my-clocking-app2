// 勤務表の種別と同じ値（勤務表と照合するため）
export type LeaveType = 'paid_leave' | 'am_leave' | 'pm_leave' | 'transfer_holiday' | 'am_transfer_holiday' | 'pm_transfer_holiday';

export const LEAVE_LABELS: Record<LeaveType, string> = {
  paid_leave: '一日有給',
  am_leave: '午前休',
  pm_leave: '午後休',
  transfer_holiday: '振替休日',
  am_transfer_holiday: '午前振休',
  pm_transfer_holiday: '午後振休',
};

// 半日の休暇（0.5日）
const HALF_LEAVE_TYPES: ReadonlySet<LeaveType> = new Set<LeaveType>(['am_leave', 'pm_leave', 'am_transfer_holiday', 'pm_transfer_holiday']);
export const isHalfLeaveType = (t: LeaveType) => HALF_LEAVE_TYPES.has(t);

// 取得日数（午前休・午後休・午前振休・午後振休は0.5日、それ以外は1日）
export function calcLeaveDays(entries: { leaveType: LeaveType }[]): number {
  return entries.reduce((sum, e) => sum + (isHalfLeaveType(e.leaveType) ? 0.5 : 1), 0);
}

export interface LeaveDateEntry {
  date: string;
  leaveType: LeaveType;
  // その日の取得理由。日ごとに理由を選べるようになる前に保存した申請にはない（申請全体の reason を使う）
  reason?: string;
}

export interface LeaveApplicationRecord {
  id: string;
  applicationDate: string;
  name: string;
  dateEntries: LeaveDateEntry[];
  // 申請全体の理由。日ごとの理由がない古い申請はこれを使う。
  // 新しく保存するときは、日ごとの理由を「、」でつないだ文を入れる（以前の版のアプリ・転送でも理由が読めるように）
  reason: string;
}

// その日の取得理由（日ごとの理由がない古い申請は、申請全体の理由）
export function leaveEntryReason(app: Pick<LeaveApplicationRecord, 'reason'>, entry: LeaveDateEntry): string {
  return entry.reason ?? app.reason ?? '';
}

// 日ごとの理由をまとめた、申請全体の理由（同じ理由は1回だけ。空の理由は除く）
export function summarizeLeaveReasons(entries: LeaveDateEntry[]): string {
  return [...new Set(entries.map((e) => (e.reason ?? '').trim()).filter(Boolean))].join('、');
}

export interface LateEarlyApplicationRecord {
  id: string;
  applicationDate: string;
  name: string;
  type: '遅刻' | '早退';
  targetDate: string;
  scheduledTime: string;
  actualTime: string;
  reason: string;
}
