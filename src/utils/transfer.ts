/**
 * transfer.ts — QRコード / カナコード転送用データ変換ユーティリティ
 *
 * QR      : バイナリ形式 v9（勤怠 + 交通費 + 付加情報 + 備考 + 交通費の行先・出発地・到着地 + 有給残日数 + 作業報告書 + 申請書類 + スキル表 + 勤務区分）
 * カナコード: コンパクトバイナリ v8（勤怠 + 交通費 + 付加情報 + 備考 + 交通費の行先・出発地・到着地 + 有給残日数 + 作業報告書 + 申請書類 + スキル表 + 勤務区分）→ カタカナ文字列
 * 付加情報 : 基準時間（勤務設定・日ごとの変更）、社員番号、苗字、対象月の有給残日数（月初）、氏名
 * 在宅    : QR・カナコードとも形式番号を上げずに末尾へ付け足している（在宅ブロック参照）
 * 休暇の日ごとの理由: 在宅ブロックのさらに後ろに、同じく形式番号を上げずに付け足している（日ごとの理由ブロック参照）
 * 半日の振替休日: 日ごとの理由ブロックのさらに後ろに、同じく形式番号を上げずに付け足している（振替の取り方ブロック参照）
 */

import type { AttendanceRecord, AttendanceType, WorkLocation, WorkSettings } from '../types/attendance';
import type { TransportRecord } from '../types/transport';
import { leaveEntryReason } from '../types/application';
import type { LeaveApplicationRecord, LateEarlyApplicationRecord, LeaveType } from '../types/application';
import type { SkillEntry, Certification, SkillSheetProfile, WorkHistoryEntry } from '../types/skill';
import { DEFAULT_SKILL_SHEET_PROFILE } from '../types/skill';
import type { WeekReportData } from './pdf';
import { generateId, getWorkLocation } from './storage';
import { EMPTY_WEEK, WEEK_LABELS } from './workReport';

// ── 型コード ───────────────────────────────────────────────────────────────────
// 4ビット（0〜15）。午前振休・午後振休（11・12）は以前の版では出勤として読まれる
const TYPE_ENCODE: Partial<Record<AttendanceType, number>> = {
  work: 0, paid_leave: 1, planned_paid_leave: 2, holiday: 3,
  absence: 4, am_leave: 5, pm_leave: 6,
  scheduled_holiday_work: 7, legal_holiday_work: 8,
  transfer_holiday_work: 9, transfer_holiday: 10,
  am_transfer_holiday: 11, pm_transfer_holiday: 12,
};
const TYPE_DECODE: AttendanceType[] = [
  'work', 'paid_leave', 'planned_paid_leave', 'holiday',
  'absence', 'am_leave', 'pm_leave', 'scheduled_holiday_work', 'legal_holiday_work',
  'transfer_holiday_work', 'transfer_holiday', 'am_transfer_holiday', 'pm_transfer_holiday',
];

// ── 時刻ヘルパー ──────────────────────────────────────────────────────────────
function toMins(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
function fromMins(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// ── 振替休日の日数差 ──────────────────────────────────────────────────────────
function dayNumber(d: string): number {
  const [y, m, day] = d.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, day) / 86400000);
}
function encodeTransferOffset(date: string, transferDate?: string): number {
  if (!transferDate) return 0;
  const diff = dayNumber(transferDate) - dayNumber(date);
  return diff >= -63 && diff <= 63 && diff !== 0 ? diff + 64 : 0;
}
function decodeTransferOffset(date: string, stored: number): string | undefined {
  if (stored === 0) return undefined;
  return new Date((dayNumber(date) + stored - 64) * 86400000).toISOString().slice(0, 10);
}

// ── 1レコード = 6バイトのパック ────────────────────────────────────────────────
// bit layout (48bit):
// [47:43] day(5)  [42:39] type(4)  [38] has_time(1)
// [37:27] clockIn(11)  [26:16] clockOut(11)
// [15:8]  break(8)  [7] noTransport(1)  [6:0] transferOffset(7)
// transferOffset: 振替休日の出勤日からの日数差 + 64（0 = なし、±63日まで）
function packRecord(r: AttendanceRecord): Uint8Array {
  const day = parseInt(r.date.slice(8, 10));
  const tc  = TYPE_ENCODE[r.type] ?? 0;
  const ht  = (r.clockIn && r.clockOut) ? 1 : 0;
  const ci  = ht ? Math.min(toMins(r.clockIn!), 0x7FE) : 0;
  const co  = ht ? Math.min(toMins(r.clockOut!), 0x7FE) : 0;
  const brk = Math.min(r.breakMinutes ?? 0, 255);
  const nt  = r.noTransport ? 1 : 0;
  const tro = encodeTransferOffset(r.date, r.transferDate);

  const buf = new Uint8Array(6);
  buf[0] = (day << 3) | (tc >> 1);
  buf[1] = ((tc & 1) << 7) | (ht << 6) | (ci >> 5);
  buf[2] = ((ci & 0x1F) << 3) | (co >> 8);
  buf[3] = co & 0xFF;
  buf[4] = brk;
  buf[5] = (nt << 7) | tro;
  return buf;
}

function unpackRecord(buf: Uint8Array, off: number, year: number, month: number): AttendanceRecord {
  const b = (i: number) => buf[off + i];
  const day = b(0) >> 3;
  const tc  = ((b(0) & 7) << 1) | (b(1) >> 7);
  const ht  = (b(1) >> 6) & 1;
  const ci  = ((b(1) & 0x3F) << 5) | (b(2) >> 3);
  const co  = ((b(2) & 7) << 8) | b(3);
  const brk = b(4);
  const nt  = b(5) >> 7;
  const tro = b(5) & 0x7F;

  const date = `${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
  return {
    id: generateId(),
    date,
    type: TYPE_DECODE[tc] ?? 'work',
    clockIn:      ht ? fromMins(ci) : undefined,
    clockOut:     ht ? fromMins(co) : undefined,
    breakMinutes: brk || undefined,
    noTransport:  nt ? true : undefined,
    transferDate: decodeTransferOffset(date, tro),
  };
}

// ── 付加情報（基準時間・社員番号・苗字）─────────────────────────────────────────
// レコード列の後ろに付加する可変長ブロック:
// [std_start:12][std_end:12] = 3 bytes（勤務設定の基準時間、0xFFF = なし）
// [id_len:1][社員番号 UTF-8] [name_len:1][苗字 UTF-8]
// [custom_count:1] + custom_count × [record_index:1][start:12][end:12]（日ごとの基準時間）
export interface TransferMeta {
  workSettings?: WorkSettings;
  employeeId?: string;
  lastName?: string;
  // 対象月の月初の有給残日数（未設定なら undefined）
  paidLeaveDays?: number;
  // 氏名（勤務表・交通費・作業報告書共通。作業報告書ブロックに含めて転送）
  name?: string;
}

// 作業報告書（対象月の週ごとの内容と総括）
export interface TransferWorkReport {
  // 第一週〜第五週。転送されなかった週（未入力）は null
  weeks: (WeekReportData | null)[];
  summary: string;
}

// 申請書類（対象月の日付を含む休暇申請書と、対象月の遅刻早退申請書）
export interface TransferApplications {
  leave: LeaveApplicationRecord[];
  lateEarly: LateEarlyApplicationRecord[];
}

// スキル表（対象月に関係なく、プロフィール・スキル・資格・職務経歴の全体）
export interface TransferSkillSheet {
  profile: SkillSheetProfile;
  skills: SkillEntry[];
  certifications: Certification[];
  workHistory: WorkHistoryEntry[];
}

// 月末の提出書類（作業報告書〜スキル表）
export interface TransferDocs {
  workReport?: TransferWorkReport;
  applications?: TransferApplications;
  skillSheet?: TransferSkillSheet;
}

const NO_TIME = 0xFFF;
const encodeTime = (t?: string) => (t && /^\d{1,2}:\d{2}$/.test(t) ? toMins(t) : NO_TIME);
const decodeTime = (v: number) => (v === NO_TIME || v >= 24 * 60 ? undefined : fromMins(v));

function pushTimePair(out: number[], a?: string, b?: string) {
  const x = encodeTime(a), y = encodeTime(b);
  out.push(x >> 4, ((x & 0xF) << 4) | (y >> 8), y & 0xFF);
}
function readTimePair(buf: Uint8Array, off: number): [string | undefined, string | undefined] {
  const x = (buf[off] << 4) | (buf[off + 1] >> 4);
  const y = ((buf[off + 1] & 0xF) << 8) | buf[off + 2];
  return [decodeTime(x), decodeTime(y)];
}

function pushText(out: number[], text?: string) {
  const enc = new TextEncoder();
  let s = text ?? '';
  // 長さは1バイトで持つため、255バイトを超える場合は文字単位で切り詰める
  while (enc.encode(s).length > 255) s = s.slice(0, -1);
  const bytes = enc.encode(s);
  out.push(bytes.length, ...bytes);
}

function encodeMeta(recs: AttendanceRecord[], meta: TransferMeta): number[] {
  const out: number[] = [];
  pushTimePair(out, meta.workSettings?.standardStartTime, meta.workSettings?.standardEndTime);
  pushText(out, meta.employeeId);
  pushText(out, meta.lastName);
  const customs = recs
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.customStartTime || r.customEndTime);
  out.push(customs.length);
  for (const { r, i } of customs) {
    out.push(i);
    pushTimePair(out, r.customStartTime, r.customEndTime);
  }
  return out;
}

// 可変長ブロックの読み取り（データが途中で切れている場合は例外）
class ByteReader {
  private buf: Uint8Array;
  off: number;
  constructor(buf: Uint8Array, off: number) {
    this.buf = buf;
    this.off = off;
  }
  private need(n: number) {
    if (this.off + n > this.buf.length) throw new Error('データが途中で切れています');
  }
  u8(): number {
    this.need(1);
    return this.buf[this.off++];
  }
  text(): string {
    const len = this.u8();
    this.need(len);
    const s = new TextDecoder().decode(this.buf.slice(this.off, this.off + len));
    this.off += len;
    return s;
  }
  longText(): string {
    const first = this.u8();
    const len = first < 0x80 ? first : ((first & 0x7F) << 8) | this.u8();
    this.need(len);
    const s = new TextDecoder().decode(this.buf.slice(this.off, this.off + len));
    this.off += len;
    return s;
  }
  timePair(): [string | undefined, string | undefined] {
    this.need(3);
    const pair = readTimePair(this.buf, this.off);
    this.off += 3;
    return pair;
  }
  atEnd(): boolean {
    return this.off >= this.buf.length;
  }
  date(): string {
    const v = (this.u8() << 8) | this.u8();
    return v === 0 ? '' : new Date((v - 1) * 86400000).toISOString().slice(0, 10);
  }
}

// 日付（YYYY-MM-DD）: [days:16]（1970-01-01 からの日数 + 1、0 = 空）
function pushDate(out: number[], d?: string) {
  const n = d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? dayNumber(d) + 1 : 0;
  const v = n > 0 && n <= 0xFFFF ? n : 0;
  out.push(v >> 8, v & 0xFF);
}

// 付加情報を読み取り、日ごとの基準時間は recs に反映する
function decodeMeta(r: ByteReader, recs: AttendanceRecord[]): TransferMeta {
  const [stdStart, stdEnd] = r.timePair();
  const employeeId = r.text();
  const lastName = r.text();
  const customCount = r.u8();
  for (let i = 0; i < customCount; i++) {
    const rec = recs[r.u8()];
    const [cs, ce] = r.timePair();
    if (rec) { rec.customStartTime = cs; rec.customEndTime = ce; }
  }
  return {
    workSettings: stdStart && stdEnd ? { standardStartTime: stdStart, standardEndTime: stdEnd } : undefined,
    employeeId: employeeId || undefined,
    lastName: lastName || undefined,
  };
}

// ── 備考ブロック ─────────────────────────────────────────────────────────────
// [note_count:1] + note_count × [record_index:1][len:1][備考 UTF-8]（備考が空のレコードは含めない）
function encodeNotes(items: { notes?: string }[]): number[] {
  const out: number[] = [];
  const withNotes = items
    .map((item, i) => ({ notes: item.notes?.trim() ?? '', i }))
    .filter(({ notes, i }) => notes !== '' && i < 256);
  out.push(withNotes.length);
  for (const { notes, i } of withNotes) {
    out.push(i);
    pushText(out, notes);
  }
  return out;
}

function decodeNotes(r: ByteReader, items: { notes?: string }[]) {
  const count = r.u8();
  for (let i = 0; i < count; i++) {
    const item = items[r.u8()];
    const notes = r.text();
    if (item) item.notes = notes;
  }
}

// ── 勤務区分ブロック ─────────────────────────────────────────────────────────
// 帰社した時間はダウンロード画面の現場勤務時間から除くため、現場以外の日の勤務区分を転送する
// [kisha_count:1] + kisha_count × [record_index:1][loc:2][reserved:3][switch:11]
// loc: WORK_LOCATIONS の番号 / switch: 午前帰社・午後帰社の切替時刻（分、0x7FF = なし）
const WORK_LOCATIONS: WorkLocation[] = ['site', 'kisha', 'am_kisha', 'pm_kisha'];
const NO_SWITCH = 0x7FF;

function encodeWorkLocations(recs: AttendanceRecord[]): number[] {
  const kisha = recs
    .map((r, i) => ({ loc: getWorkLocation(r), sw: r.kishaSwitchTime, i }))
    .filter(({ loc, i }) => loc !== 'site' && i < 256);
  const out: number[] = [kisha.length];
  for (const { loc, sw, i } of kisha) {
    const v = sw && /^\d{1,2}:\d{2}$/.test(sw) ? Math.min(toMins(sw), NO_SWITCH - 1) : NO_SWITCH;
    out.push(i, (WORK_LOCATIONS.indexOf(loc) << 6) | (v >> 8), v & 0xFF);
  }
  return out;
}

function decodeWorkLocations(r: ByteReader, recs: AttendanceRecord[]) {
  const count = r.u8();
  for (let i = 0; i < count; i++) {
    const rec = recs[r.u8()];
    const hi = r.u8(), lo = r.u8();
    const loc = WORK_LOCATIONS[hi >> 6];
    const sw = ((hi & 7) << 8) | lo;
    if (!rec || loc === 'site') continue;
    rec.workLocation = loc;
    rec.kishaSwitchTime = loc !== 'kisha' && sw < 24 * 60 ? fromMins(sw) : undefined;
  }
}

// ── 在宅ブロック ─────────────────────────────────────────────────────────────
// [remote_count:1] + remote_count × [record_index:1]（在宅の日のレコード番号）
// 形式番号を上げずに末尾へ付け足している。以前の版は末尾の余りを読まないので、新しい版のコードもそのまま取り込める
// （在宅のフラグだけが落ちる。備考の「＊」（以前の版は「在宅」）は備考ブロックで届く）。このブロックが無いコードは在宅なしとして読む
function encodeWorkFromHome(recs: AttendanceRecord[]): number[] {
  const idx = recs.flatMap((r, i) => (r.workFromHome && i < 256 ? [i] : []));
  return [idx.length, ...idx];
}

function decodeWorkFromHome(r: ByteReader, recs: AttendanceRecord[]) {
  if (r.atEnd()) return;
  const count = r.u8();
  for (let i = 0; i < count; i++) {
    const rec = recs[r.u8()];
    if (rec) rec.workFromHome = true;
  }
}

// ── 休暇申請の日ごとの理由ブロック ───────────────────────────────────────────
// [leave_count:1] + leave_count × [flag:1]（+ flag = 1 のときだけ [entry_count:1] + entry_count × [理由: 長文]）
// 申請書類ブロックの休暇申請と同じ順・同じ件数（255件まで）。flag = 0 は「日ごとの理由がない、またはすべて申請全体の理由と同じ」。
// 在宅ブロックの後ろに形式番号を上げずに付け足している。以前の版は読まないので、申請全体の理由
// （日ごとの理由を「、」でつないだ文）だけが届く。このブロックが無いコードは日ごとの理由なしとして読む
function encodeLeaveEntryReasons(apps?: TransferApplications): number[] {
  const leave = (apps?.leave ?? []).slice(0, 255);
  const out = [leave.length];
  for (const b of leave) {
    const entries = b.dateEntries.slice(0, 255);
    if (entries.every((e) => leaveEntryReason(b, e) === b.reason)) {
      out.push(0);
      continue;
    }
    out.push(1, entries.length);
    for (const e of entries) pushLongText(out, leaveEntryReason(b, e));
  }
  return out;
}

function decodeLeaveEntryReasons(r: ByteReader, apps?: TransferApplications) {
  if (r.atEnd()) return;
  const count = r.u8();
  for (let i = 0; i < count; i++) {
    if (r.u8() !== 1) continue;
    const entryCount = r.u8();
    for (let j = 0; j < entryCount; j++) {
      const reason = r.longText();
      const entry = apps?.leave[i]?.dateEntries[j];
      if (entry) entry.reason = reason;
    }
  }
}

// ── 振替の取り方ブロック ─────────────────────────────────────────────────────
// [count:1] + count × [record_index:1][flags:1][date2:1]
// flags: bit0 = 半日の振替休日出勤 / date2: 2回目の振替休日の出勤日からの日数差 + 64（0 = なし。勤怠レコードの振替休日と同じ形）
// 1日出勤・振替休日1日（以前からの形）の振替休日出勤は含めない。
// 日ごとの理由ブロックの後ろに形式番号を上げずに付け足している。以前の版は読まないので、1回目の振替休日だけが届く。
// このブロックが無いコードは、どの振替休日出勤も1日出勤・振替休日1日として読む
function encodeTransferModes(recs: AttendanceRecord[]): number[] {
  const items = recs
    .map((r, i) => ({ r, i }))
    .filter(({ r, i }) => r.type === 'transfer_holiday_work' && (r.transferHalfWork || r.transferDate2) && i < 256);
  const out = [items.length];
  for (const { r, i } of items) {
    out.push(i, r.transferHalfWork ? 1 : 0, r.transferHalfWork ? 0 : encodeTransferOffset(r.date, r.transferDate2));
  }
  return out;
}

function decodeTransferModes(r: ByteReader, recs: AttendanceRecord[]) {
  if (r.atEnd()) return;
  const count = r.u8();
  for (let i = 0; i < count; i++) {
    const rec = recs[r.u8()];
    const flags = r.u8();
    const date2 = r.u8();
    if (!rec || rec.type !== 'transfer_holiday_work') continue;
    if (flags & 1) rec.transferHalfWork = true;
    else rec.transferDate2 = decodeTransferOffset(rec.date, date2);
  }
}

// ── 交通費の行先・出発地・到着地ブロック ─────────────────────────────────────────
// 同じ経路が毎日並ぶことが多いため、文字列は重複を除いた表にして番号で参照する
// [str_count:1] + str_count × [len:1][UTF-8]
// + 交通費レコードごとに [destination:1][from:1][to:1]（文字列表の番号 + 1、0 = 空）
function encodeRouteTexts(trp: TransportRecord[]): number[] {
  const table: string[] = [];
  const indexOf = (text: string | undefined) => {
    const s = text?.trim() ?? '';
    if (!s) return 0;
    let i = table.indexOf(s);
    if (i < 0) {
      if (table.length >= 255) return 0; // 文字列表の上限（通常は到達しない）
      i = table.push(s) - 1;
    }
    return i + 1;
  };
  const refs = trp.flatMap((r) => [indexOf(r.destination), indexOf(r.from), indexOf(r.to)]);
  const out: number[] = [table.length];
  for (const s of table) pushText(out, s);
  out.push(...refs);
  return out;
}

function decodeRouteTexts(r: ByteReader, trp: TransportRecord[]) {
  const count = r.u8();
  const table: string[] = [];
  for (let i = 0; i < count; i++) table.push(r.text());
  const lookup = (n: number) => (n > 0 ? table[n - 1] ?? '' : '');
  for (const rec of trp) {
    rec.destination = lookup(r.u8());
    rec.from = lookup(r.u8());
    rec.to = lookup(r.u8());
  }
}

// ── 有給残日数ブロック ───────────────────────────────────────────────────────
// [has:1] + has=1 のとき [half_days:16]（0.5日単位の日数）
function encodePaidLeave(meta: TransferMeta): number[] {
  if (meta.paidLeaveDays === undefined || !Number.isFinite(meta.paidLeaveDays)) return [0];
  const halfDays = Math.min(Math.max(Math.round(meta.paidLeaveDays * 2), 0), 0xFFFF);
  return [1, halfDays >> 8, halfDays & 0xFF];
}

function decodePaidLeave(r: ByteReader, meta: TransferMeta) {
  if (r.u8() !== 1) return;
  const halfDays = (r.u8() << 8) | r.u8();
  meta.paidLeaveDays = halfDays / 2;
}

// ── 作業報告書ブロック ───────────────────────────────────────────────────────
// [name_len:1][氏名 UTF-8] [総括: 長文] [week_mask:1]（bit i = 第i+1週を含む）
// + 含む週ごとに [condFirst:4][condSecond:4]（CONDITIONS の番号）
//   + 長文 × 6（使用ツール・前半理由・後半理由・良かった点・悪かった点・備考）
// 長文: 長さ 0〜127 は1バイト、128〜32767 は2バイト（先頭ビット=1）+ UTF-8
const WR_CONDITIONS = ['', '◎', '○', '△', '×'];
const WR_TEXT_FIELDS = ['tools', 'reasonFirst', 'reasonSecond', 'goodPoints', 'badPoints', 'notes'] as const;

function pushLongText(out: number[], text?: string) {
  const enc = new TextEncoder();
  let s = text ?? '';
  while (enc.encode(s).length > 0x7FFF) s = s.slice(0, -1);
  const bytes = enc.encode(s);
  if (bytes.length < 0x80) out.push(bytes.length);
  else out.push(0x80 | (bytes.length >> 8), bytes.length & 0xFF);
  for (const b of bytes) out.push(b);
}

function isEmptyWeek(w: WeekReportData): boolean {
  return (Object.keys(EMPTY_WEEK) as (keyof WeekReportData)[]).every((k) => (w[k] ?? '') === EMPTY_WEEK[k]);
}

function encodeWorkReport(meta: TransferMeta, report?: TransferWorkReport): number[] {
  const out: number[] = [];
  pushText(out, meta.name);
  pushLongText(out, report?.summary);
  const weeks = WEEK_LABELS.map((_, i) => report?.weeks[i] ?? null);
  const included = weeks.map((w) => !!w && !isEmptyWeek(w));
  out.push(included.reduce((mask, inc, i) => (inc ? mask | (1 << i) : mask), 0));
  weeks.forEach((w, i) => {
    if (!w || !included[i]) return;
    const c1 = Math.max(WR_CONDITIONS.indexOf(w.conditionFirst), 0);
    const c2 = Math.max(WR_CONDITIONS.indexOf(w.conditionSecond), 0);
    out.push((c1 << 4) | c2);
    for (const f of WR_TEXT_FIELDS) pushLongText(out, w[f]);
  });
  return out;
}

function decodeWorkReport(r: ByteReader, meta: TransferMeta): TransferWorkReport | undefined {
  const name = r.text();
  if (name) meta.name = name;
  const summary = r.longText();
  const mask = r.u8();
  const weeks: (WeekReportData | null)[] = WEEK_LABELS.map(() => null);
  for (let i = 0; i < WEEK_LABELS.length; i++) {
    if (!(mask & (1 << i))) continue;
    const c = r.u8();
    const w: WeekReportData = {
      ...EMPTY_WEEK,
      conditionFirst: WR_CONDITIONS[c >> 4] ?? '',
      conditionSecond: WR_CONDITIONS[c & 0xF] ?? '',
    };
    for (const f of WR_TEXT_FIELDS) w[f] = r.longText();
    weeks[i] = w;
  }
  if (mask === 0 && summary === '') return undefined;
  return { weeks, summary };
}

// ── 申請書類ブロック ─────────────────────────────────────────────────────────
// [leave_count:1] + leave_count × ([申請日:16][氏名: 短文][entry_count:1]
//   + entry_count × [日付:16][休暇種別:1] + [理由: 長文])
// [le_count:1] + le_count × ([申請日:16][氏名: 短文][遅刻=0 / 早退=1:1][対象日:16]
//   [予定時刻・実際の時刻:24] + [理由: 長文])
// 午前振休・午後振休（4・5）は以前の版では一日有給として読まれる
const LEAVE_TYPES: LeaveType[] = ['paid_leave', 'am_leave', 'pm_leave', 'transfer_holiday', 'am_transfer_holiday', 'pm_transfer_holiday'];

function encodeApplications(apps?: TransferApplications): number[] {
  const out: number[] = [];
  const leave = (apps?.leave ?? []).slice(0, 255);
  out.push(leave.length);
  for (const b of leave) {
    pushDate(out, b.applicationDate);
    pushText(out, b.name);
    const entries = b.dateEntries.slice(0, 255);
    out.push(entries.length);
    for (const e of entries) {
      pushDate(out, e.date);
      out.push(Math.max(LEAVE_TYPES.indexOf(e.leaveType), 0));
    }
    pushLongText(out, b.reason);
  }
  const lateEarly = (apps?.lateEarly ?? []).slice(0, 255);
  out.push(lateEarly.length);
  for (const a of lateEarly) {
    pushDate(out, a.applicationDate);
    pushText(out, a.name);
    out.push(a.type === '早退' ? 1 : 0);
    pushDate(out, a.targetDate);
    pushTimePair(out, a.scheduledTime, a.actualTime);
    pushLongText(out, a.reason);
  }
  return out;
}

function decodeApplications(r: ByteReader): TransferApplications | undefined {
  const leave: LeaveApplicationRecord[] = [];
  const leaveCount = r.u8();
  for (let i = 0; i < leaveCount; i++) {
    const applicationDate = r.date();
    const name = r.text();
    const entryCount = r.u8();
    const dateEntries: LeaveApplicationRecord['dateEntries'] = [];
    for (let j = 0; j < entryCount; j++) {
      const date = r.date();
      dateEntries.push({ date, leaveType: LEAVE_TYPES[r.u8()] ?? 'paid_leave' });
    }
    leave.push({ id: generateId(), applicationDate, name, dateEntries, reason: r.longText() });
  }
  const lateEarly: LateEarlyApplicationRecord[] = [];
  const leCount = r.u8();
  for (let i = 0; i < leCount; i++) {
    const applicationDate = r.date();
    const name = r.text();
    const type = r.u8() === 1 ? '早退' : '遅刻';
    const targetDate = r.date();
    const [scheduledTime, actualTime] = r.timePair();
    lateEarly.push({
      id: generateId(), applicationDate, name, type, targetDate,
      scheduledTime: scheduledTime ?? '', actualTime: actualTime ?? '', reason: r.longText(),
    });
  }
  if (leave.length === 0 && lateEarly.length === 0) return undefined;
  return { leave, lateEarly };
}

// ── スキル表ブロック ─────────────────────────────────────────────────────────
// [has:1] + has=1 のとき
//   プロフィール: 長文 × 7（氏名・年齢・住所・所属・経験年数・最寄駅・自己PR）
//   スキル: [cat_count:1] + 長文 × cat_count（カテゴリの文字列表）
//     + [skill_count:1] + skill_count × ([カテゴリ番号:1] + 長文 × 2（スキル名・経験年数）)
//   資格: [cert_count:1] + cert_count × 長文 × 2（資格名・取得年月）
//   職務経歴: [wh_count:1] + wh_count × 長文 × 12
const SKILL_PROFILE_FIELDS = [
  'name', 'age', 'address', 'company', 'totalExperience', 'nearestStation', 'selfPR',
] as const satisfies readonly (keyof SkillSheetProfile)[];
const WORK_HISTORY_FIELDS = [
  'startDate', 'endDate', 'duration', 'clientType', 'systemName', 'machine',
  'os', 'languages', 'db', 'tools', 'role', 'workProcess',
] as const satisfies readonly (keyof WorkHistoryEntry)[];

function isEmptySkillSheet(s: TransferSkillSheet): boolean {
  return SKILL_PROFILE_FIELDS.every((f) => !s.profile[f]?.trim()) &&
    s.skills.length === 0 && s.certifications.length === 0 && s.workHistory.length === 0;
}

function encodeSkillSheet(sheet?: TransferSkillSheet): number[] {
  if (!sheet || isEmptySkillSheet(sheet)) return [0];
  const out: number[] = [1];
  for (const f of SKILL_PROFILE_FIELDS) pushLongText(out, sheet.profile[f]);
  const skills = sheet.skills.slice(0, 255);
  const categories = [...new Set(skills.map((s) => s.category))].slice(0, 255);
  out.push(categories.length);
  for (const c of categories) pushLongText(out, c);
  out.push(skills.length);
  for (const s of skills) {
    out.push(Math.max(categories.indexOf(s.category), 0));
    pushLongText(out, s.skillName);
    pushLongText(out, s.experienceYears);
  }
  const certs = sheet.certifications.slice(0, 255);
  out.push(certs.length);
  for (const c of certs) {
    pushLongText(out, c.name);
    pushLongText(out, c.acquiredDate);
  }
  const history = sheet.workHistory.slice(0, 255);
  out.push(history.length);
  for (const h of history) for (const f of WORK_HISTORY_FIELDS) pushLongText(out, h[f]);
  return out;
}

function decodeSkillSheet(r: ByteReader): TransferSkillSheet | undefined {
  if (r.u8() !== 1) return undefined;
  const profile: SkillSheetProfile = { ...DEFAULT_SKILL_SHEET_PROFILE };
  for (const f of SKILL_PROFILE_FIELDS) profile[f] = r.longText();
  const categories: string[] = [];
  const catCount = r.u8();
  for (let i = 0; i < catCount; i++) categories.push(r.longText());
  const skills: SkillEntry[] = [];
  const skillCount = r.u8();
  for (let i = 0; i < skillCount; i++) {
    const category = categories[r.u8()] ?? '';
    const skillName = r.longText();
    skills.push({ id: generateId(), category, skillName, experienceYears: r.longText() });
  }
  const certifications: Certification[] = [];
  const certCount = r.u8();
  for (let i = 0; i < certCount; i++) {
    const name = r.longText();
    certifications.push({ id: generateId(), name, acquiredDate: r.longText() });
  }
  const workHistory: WorkHistoryEntry[] = [];
  const whCount = r.u8();
  for (let i = 0; i < whCount; i++) {
    const h = { id: generateId() } as WorkHistoryEntry;
    for (const f of WORK_HISTORY_FIELDS) h[f] = r.longText();
    workHistory.push(h);
  }
  return { profile, skills, certifications, workHistory };
}

// ── 提出書類（作業報告書〜スキル表）─────────────────────────────────────────────
function encodeDocs(meta: TransferMeta, docs: TransferDocs): number[] {
  return [
    ...encodeWorkReport(meta, docs.workReport), ...encodeApplications(docs.applications), ...encodeSkillSheet(docs.skillSheet),
  ];
}

// withAppsAndSkill: 申請書類・スキル表ブロックを含むバージョンか
function decodeDocs(r: ByteReader, meta: TransferMeta, withAppsAndSkill: boolean): TransferDocs {
  const workReport = decodeWorkReport(r, meta);
  if (!withAppsAndSkill) return { workReport };
  const applications = decodeApplications(r);
  return { workReport, applications, skillSheet: decodeSkillSheet(r) };
}

// ── 月ごとバイナリ encode / decode ─────────────────────────────────────────────
// ヘッダー: [ver:1][year_hi:1][year_lo:1][month:1][count:1] = 5 bytes
// ver 1: レコードのみ / ver 2: レコード + 付加情報 / ver 3: レコード + 付加情報 + 備考
// ver 4: ver 3 + 交通費ブロック [trp_count:1] + trp_count × 4 bytes + 交通費の備考 + 行先・出発地・到着地
// ver 5: ver 4 + 有給残日数ブロック
// ver 6: ver 5 + 作業報告書ブロック
// ver 7: ver 6 + 申請書類ブロック + スキル表ブロック
// ver 8: ver 7 + 勤務区分ブロック（+ 末尾に在宅ブロック。形式番号は 8 のまま）
export function encodeMonth(
  records: AttendanceRecord[], transportRecords: TransportRecord[], year: number, month: number, meta: TransferMeta = {},
  docs: TransferDocs = {},
): Uint8Array {
  const prefix = `${year}-${String(month).padStart(2,'0')}`;
  const recs = records
    .filter(r => r.date.startsWith(prefix))
    .sort((a, b) => a.date.localeCompare(b.date));
  const trpRecs = transportRecords
    .filter(r => r.date.startsWith(prefix))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 255);
  const trpBytes = [trpRecs.length];
  trpRecs.forEach((r) => trpBytes.push(...packTransport(r)));
  const metaBytes = [
    ...encodeMeta(recs, meta), ...encodeNotes(recs),
    ...trpBytes, ...encodeNotes(trpRecs), ...encodeRouteTexts(trpRecs),
    ...encodePaidLeave(meta), ...encodeDocs(meta, docs), ...encodeWorkLocations(recs), ...encodeWorkFromHome(recs),
    ...encodeLeaveEntryReasons(docs.applications), ...encodeTransferModes(recs),
  ];
  const buf = new Uint8Array(5 + recs.length * 6 + metaBytes.length);
  buf[0] = 8; buf[1] = year >> 8; buf[2] = year & 0xFF; buf[3] = month; buf[4] = recs.length;
  recs.forEach((r, i) => buf.set(packRecord(r), 5 + i * 6));
  buf.set(metaBytes, 5 + recs.length * 6);
  return buf;
}

export function decodeMonth(buf: Uint8Array): {
  records: AttendanceRecord[]; transportRecords: TransportRecord[]; year: number; month: number; meta?: TransferMeta;
  docs?: TransferDocs;
  // 勤務区分・申請書類・スキル表などを含まない旧形式のコード（送る側のアプリが古い版）
  oldFormat: boolean;
} | null {
  try {
    const ver = buf[0];
    if (buf.length < 5 || ver < 1 || ver > 8) return null;
    const year  = (buf[1] << 8) | buf[2];
    const month = buf[3];
    const count = buf[4];
    if (buf.length < 5 + count * 6) return null;
    const records: AttendanceRecord[] = [];
    for (let i = 0; i < count; i++) records.push(unpackRecord(buf, 5 + i * 6, year, month));
    if (ver === 1) return { records, transportRecords: [], year, month, oldFormat: true };
    const reader = new ByteReader(buf, 5 + count * 6);
    const meta = decodeMeta(reader, records);
    if (ver >= 3) decodeNotes(reader, records);
    const transportRecords: TransportRecord[] = [];
    if (ver >= 4) {
      const trpCount = reader.u8();
      const trpStart = reader.off;
      if (buf.length < trpStart + trpCount * 4) return null;
      for (let i = 0; i < trpCount; i++) transportRecords.push(unpackTransport(buf, trpStart + i * 4, year, month));
      reader.off = trpStart + trpCount * 4;
      decodeNotes(reader, transportRecords);
      decodeRouteTexts(reader, transportRecords);
    }
    if (ver >= 5) decodePaidLeave(reader, meta);
    const docs = ver >= 6 ? decodeDocs(reader, meta, ver >= 7) : undefined;
    if (ver >= 8) {
      decodeWorkLocations(reader, records);
      decodeWorkFromHome(reader, records);
      decodeLeaveEntryReasons(reader, docs?.applications);
      decodeTransferModes(reader, records);
    }
    return { records, transportRecords, year, month, meta, docs, oldFormat: ver < 8 };
  } catch { return null; }
}

// ── 交通費コンパクトバイナリ（4 bytes/record）────────────────────────────────
// bit layout (4 bytes):
// byte0: [day:5][tripType:1][amount_hi2:2]
// byte1: [amount_mid8:8]
// byte2: [amount_lo8:8]
// byte3: [amount_last2:2][reserved:6]
// amount: 20 bits → max ¥1,048,575
// ※ 行先/出発地/到着地・備考のテキストは別ブロック（備考ブロック・行先ブロック）で転送
function packTransport(r: TransportRecord): Uint8Array {
  const day = parseInt(r.date.slice(8, 10));
  const tt  = r.tripType === 'oneway' ? 1 : 0;
  const amt = Math.min(r.amount, 0xFFFFF); // 20 bits
  const buf = new Uint8Array(4);
  buf[0] = (day << 3) | (tt << 2) | (amt >> 18);
  buf[1] = (amt >> 10) & 0xFF;
  buf[2] = (amt >> 2)  & 0xFF;
  buf[3] = (amt & 3)   << 6;
  return buf;
}

function unpackTransport(buf: Uint8Array, off: number, year: number, month: number): TransportRecord {
  const b0 = buf[off], b1 = buf[off + 1], b2 = buf[off + 2], b3 = buf[off + 3];
  const day = b0 >> 3;
  const tt  = (b0 >> 2) & 1;
  const amt = ((b0 & 3) << 18) | (b1 << 10) | (b2 << 2) | (b3 >> 6);
  const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    id: generateId(),
    date,
    destination: '',
    from: '',
    to: '',
    tripType: tt ? 'oneway' : 'roundtrip',
    amount: amt,
    notes: '',
  };
}

// ── QR バイナリ形式 v2 〜 v9 ──────────────────────────────────────────────────
// QRテキスト = "QR2:" + base64(バイナリ)
// ヘッダー (7 bytes): [ver][year_hi][year_lo][month][att_count][trp_count][flags]
// 勤怠: att_count × 6 bytes（既存フォーマット）
// 交通費: trp_count × 4 bytes（テキストは後ろのブロックで転送）
// 付加情報: ver 3 以降（基準時間・社員番号・苗字）
// 備考: ver 4 以降（勤怠の備考 → 交通費の備考の順に備考ブロックを2つ）
// 交通費の行先・出発地・到着地: ver 5 以降
// 有給残日数: ver 6 以降
// 作業報告書（氏名を含む）: ver 7 以降
// 申請書類・スキル表: ver 8 以降
// 勤務区分: ver 9 以降（+ 末尾に在宅ブロック。形式番号は 9 のまま）
//
// 旧 JSON 形式 (v1) との後方互換: decodeQR が両方を自動判別
const QR2_PREFIX = 'QR2:';

export function encodeQR(
  att: AttendanceRecord[], trp: TransportRecord[], year: number, month: number, meta: TransferMeta = {},
  docs: TransferDocs = {},
): string {
  const prefix = `${year}-${String(month).padStart(2, '0')}`;
  const attRecs = att.filter(r => r.date.startsWith(prefix)).sort((a, b) => a.date.localeCompare(b.date));
  const trpRecs = trp.filter(r => r.date.startsWith(prefix)).sort((a, b) => a.date.localeCompare(b.date));

  const metaBytes = [
    ...encodeMeta(attRecs, meta), ...encodeNotes(attRecs), ...encodeNotes(trpRecs), ...encodeRouteTexts(trpRecs),
    ...encodePaidLeave(meta), ...encodeDocs(meta, docs), ...encodeWorkLocations(attRecs), ...encodeWorkFromHome(attRecs),
    ...encodeLeaveEntryReasons(docs.applications), ...encodeTransferModes(attRecs),
  ];
  const dataLen = 7 + attRecs.length * 6 + trpRecs.length * 4;
  const buf = new Uint8Array(dataLen + metaBytes.length);
  buf[0] = 9;                            // version
  buf[1] = year >> 8; buf[2] = year & 0xFF;
  buf[3] = month;
  buf[4] = attRecs.length;
  buf[5] = trpRecs.length;
  buf[6] = 0;                              // flags (reserved)
  attRecs.forEach((r, i) => buf.set(packRecord(r),    7 + i * 6));
  trpRecs.forEach((r, i) => buf.set(packTransport(r), 7 + attRecs.length * 6 + i * 4));
  buf.set(metaBytes, dataLen);

  let binary = '';
  buf.forEach(b => (binary += String.fromCharCode(b)));
  return QR2_PREFIX + btoa(binary);
}

export function decodeQR(text: string): {
  att: AttendanceRecord[]; trp: TransportRecord[]; year: number; month: number; meta?: TransferMeta;
  docs?: TransferDocs;
  // 勤務区分・申請書類・スキル表などを含まない旧形式のコード（送る側のアプリが古い版）
  oldFormat: boolean;
} | null {
  // ── v2 バイナリ形式 ──
  if (text.startsWith(QR2_PREFIX)) {
    try {
      const binary = atob(text.slice(QR2_PREFIX.length));
      const buf = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) buf[i] = binary.charCodeAt(i);
      const ver = buf[0];
      if (buf.length < 7 || ver < 2 || ver > 9) return null;
      const year   = (buf[1] << 8) | buf[2];
      const month  = buf[3];
      const attCnt = buf[4];
      const trpCnt = buf[5];
      if (buf.length < 7 + attCnt * 6 + trpCnt * 4) return null;
      const att: AttendanceRecord[] = [];
      for (let i = 0; i < attCnt; i++) att.push(unpackRecord(buf, 7 + i * 6, year, month));
      const trp: TransportRecord[] = [];
      for (let i = 0; i < trpCnt; i++) trp.push(unpackTransport(buf, 7 + attCnt * 6 + i * 4, year, month));
      if (ver === 2) return { att, trp, year, month, oldFormat: true };
      const reader = new ByteReader(buf, 7 + attCnt * 6 + trpCnt * 4);
      const meta = decodeMeta(reader, att);
      if (ver >= 4) {
        decodeNotes(reader, att);
        decodeNotes(reader, trp);
      }
      if (ver >= 5) decodeRouteTexts(reader, trp);
      if (ver >= 6) decodePaidLeave(reader, meta);
      const docs = ver >= 7 ? decodeDocs(reader, meta, ver >= 8) : undefined;
      if (ver >= 9) {
        decodeWorkLocations(reader, att);
        decodeWorkFromHome(reader, att);
        decodeLeaveEntryReasons(reader, docs?.applications);
        decodeTransferModes(reader, att);
      }
      return { att, trp, year, month, meta, docs, oldFormat: ver < 9 };
    } catch { return null; }
  }

  // ── v1 JSON 形式（後方互換）──
  try {
    interface QRPayload { v: 1; y: number; m: number; att: AttendanceRecord[]; trp: TransportRecord[] }
    const p: QRPayload = JSON.parse(text);
    if (p.v !== 1 || !p.att) return null;
    const att = (p.att ?? []).map(r => ({ ...r, id: generateId() }));
    const trp = (p.trp ?? []).map(r => ({ ...r, id: generateId() }));
    return { att, trp, year: p.y, month: p.m, oldFormat: true };
  } catch { return null; }
}

// ── カナコード: バイト ↔ カタカナ ─────────────────────────────────────────────
// Base64(パディングなし) 64文字 → カタカナ 64文字に対応させることでカナコードを生成
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
//           ← A-Z(26) a-z(26) 0-9(10) +/(2) = 64 ─────────────────────────────
const KANA = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲンァィゥェォッャュョーガギグゲゴザジズ';
//            ↑ 基本カタカナ46 + 小文字9 + ー1 + 濁音8 = 64 ──────────────────────

if (import.meta.env.DEV && B64.length !== KANA.length) {
  console.error(`transfer.ts: B64(${B64.length}) ≠ KANA(${KANA.length})`);
}

export function bytesToJumon(bytes: Uint8Array): string {
  let bin = '';
  bytes.forEach(b => bin += String.fromCharCode(b));
  // base64(no padding) → kana substitution
  return btoa(bin).replace(/=/g, '').split('').map(c => {
    const i = B64.indexOf(c);
    return i >= 0 ? KANA[i] : c;
  }).join('');
}

export function jumonToBytes(kana: string): Uint8Array | null {
  const clean = kana.replace(/\s/g, '');
  let b64 = clean.split('').map(c => {
    const i = KANA.indexOf(c);
    return i >= 0 ? B64[i] : c;
  }).join('');
  // padding を復元
  while (b64.length % 4 !== 0) b64 += '=';
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch { return null; }
}

// カナコード表示用フォーマット: 5文字ずつグループ化し、5グループで改行
export function formatJumon(raw: string): string {
  const chars = raw.replace(/\s/g, '');
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += 5) groups.push(chars.slice(i, i + 5));
  const lines: string[] = [];
  for (let i = 0; i < groups.length; i += 5) lines.push(groups.slice(i, i + 5).join('　'));
  return lines.join('\n');
}
