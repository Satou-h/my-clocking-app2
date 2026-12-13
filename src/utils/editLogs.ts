/**
 * editLogs.ts — 「修正の記録」（リーダー・管理者がメンバーのデータを修正した記録）
 *
 * ・記録はデータベースのトリガー（private.record_review_edit）が edit_logs に書く。アプリは読むだけ
 *   （提出の前後にかかわらず、本人以外が勤怠・交通費・申請書類・経費精算書・作業報告書・スキル表を変えたときに残る）
 * ・本人は自分のデータへの修正、リーダー・管理者は全員分を読める（RLS で制限）
 * ・同じ人が同じ行を続けて直した分は、データベースで1件にまとめてある（変更前は最初の内容、変更後は最後の内容）
 * ・読み込んだ記録は画面にだけ持つ（端末には保存しない）
 */
import { supabase } from './supabase';
import { ATTENDANCE_TYPE_LABELS, WORK_LOCATION_LABELS } from '../types/attendance';
import { TRIP_TYPE_LABELS } from '../types/transport';
import { LEAVE_LABELS } from '../types/application';
import { EMPTY_WEEK, WEEK_LABELS } from './workReport';

export type EditAction = 'insert' | 'update' | 'delete';
export type EditDocStatus = '' | 'submitted' | 'rejected';
type Row = Record<string, unknown>;

export interface EditLog {
  id: number;
  // データの持ち主（修正された人）
  userId: string;
  editorId: string | null;
  // 修正したときの氏名
  editorName: string;
  table: string;
  action: EditAction;
  oldData: Row | null;
  newData: Row | null;
  // 行が含まれる書類の年月（'2026-11' の形）
  months: string[];
  // 修正したときの書類の状況
  docStatus: EditDocStatus;
  // 最初に修正した日時と、最後に修正した日時（続けて直した分をまとめている）
  createdAt: string;
  updatedAt: string;
}

export const ACTION_LABELS: Record<EditAction, string> = { insert: '追加', update: '変更', delete: '削除' };
export const DOC_STATUS_LABELS: Record<EditDocStatus, string> = { '': '未提出', submitted: '提出済み', rejected: '差し戻し' };

export const EDIT_LOG_PAGE_SIZE = 50;

const COLUMNS = 'id,user_id,editor_id,editor_name,table_name,action,old_data,new_data,months,doc_status,created_at,updated_at';

const obj = (v: unknown): Row | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Row : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function parseLog(row: Row): EditLog | null {
  const action = row.action;
  if (action !== 'insert' && action !== 'update' && action !== 'delete') return null;
  const status = row.doc_status;
  return {
    id: Number(row.id),
    userId: str(row.user_id),
    editorId: typeof row.editor_id === 'string' ? row.editor_id : null,
    editorName: str(row.editor_name),
    table: str(row.table_name),
    action,
    oldData: obj(row.old_data),
    newData: obj(row.new_data),
    months: Array.isArray(row.months) ? row.months.filter((m): m is string => typeof m === 'string') : [],
    docStatus: status === 'submitted' || status === 'rejected' ? status : '',
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function errorText(e: { message: string; code?: string }): string {
  // 表がまだないデータベース（SQL を当てる前）
  if (e.code === '42P01' || e.code === 'PGRST205') return '修正の記録の機能が、データベースにまだ用意されていません。管理者に連絡してください';
  if (!e.code && /fetch|network|load failed/i.test(e.message)) return 'サーバーに接続できません。通信状態を確認してください';
  return e.message;
}

export interface EditLogFilter {
  // この人のデータへの修正だけ（省略すると読める範囲すべて）
  userId?: string;
  // この年月の書類への修正だけ（'2026-11' の形）
  month?: string;
}

// 新しい順に読み込む。offset 件目から EDIT_LOG_PAGE_SIZE 件。続きがあれば hasMore
export async function fetchEditLogs(filter: EditLogFilter, offset = 0): Promise<{ items: EditLog[]; hasMore: boolean }> {
  let q = supabase.from('edit_logs').select(COLUMNS)
    .order('updated_at', { ascending: false })
    .order('id', { ascending: false })
    .range(offset, offset + EDIT_LOG_PAGE_SIZE); // 1件多く読んで続きがあるかを見る
  if (filter.userId) q = q.eq('user_id', filter.userId);
  if (filter.month) q = q.contains('months', [filter.month]);
  const { data, error } = await q;
  if (error) throw new Error(errorText(error));
  const rows = ((data ?? []) as Row[]).map(parseLog).filter((l): l is EditLog => l !== null);
  return { items: rows.slice(0, EDIT_LOG_PAGE_SIZE), hasMore: rows.length > EDIT_LOG_PAGE_SIZE };
}

// ── 記録の中身を、画面に出す言葉にする ────────────────────────────────────────

export interface EditChange {
  label: string;
  // 変更前・変更後（追加なら変更前なし、削除なら変更後なし）
  before?: string;
  after?: string;
}

export interface EditLogView {
  // 「勤怠」「交通費」など
  docLabel: string;
  // どの行か（「2026年11月3日（火）」など）
  subject: string;
  changes: EditChange[];
}

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
const EMPTY = '（空欄）';

function fmtDate(v: unknown): string {
  const s = str(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日（${WEEKDAYS[d.getDay()]}）`;
}
function fmtShortDate(v: unknown): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(v));
  return m ? `${Number(m[2])}/${Number(m[3])}` : str(v);
}
const fmtYearMonth = (r: Row) => (r.year != null && r.month != null ? `${r.year}年${r.month}月` : '');
const labelOf = (labels: Record<string, string>) => (v: unknown) => labels[str(v)] ?? str(v);
const yesNo = (v: unknown) => (v === true ? 'はい' : 'いいえ');

// 値を文字にする（空は空文字）
type Format = (v: unknown) => string;
const plain: Format = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

interface FieldDef {
  key: string;
  label: string;
  format?: Format;
  // 追加・削除のときに出さない値（「いいえ」「現場」など初期値のまま）
  omitAlone?: string;
  // 見出しに出している列（追加・削除のときは出さない）
  inSubject?: boolean;
}

// 行の列を1つずつ比べる。after/before が null なら追加・削除（空の値は出さない）
function diffFields(before: Row | null, after: Row | null, fields: FieldDef[], prefix = ''): EditChange[] {
  const out: EditChange[] = [];
  for (const f of fields) {
    const fmt = f.format ?? plain;
    const b = before ? fmt(before[f.key]) : '';
    const a = after ? fmt(after[f.key]) : '';
    if (before && after && b === a) continue;
    if (!before || !after) {
      const v = before ? b : a;
      if (v === '' || v === f.omitAlone || f.inSubject) continue;
    }
    out.push({
      label: prefix + f.label,
      ...(before ? { before: b || EMPTY } : {}),
      ...(after ? { after: a || EMPTY } : {}),
    });
  }
  return out;
}

// 定義にない列（あとから増えた列など）も、変わっていれば出す
function diffRest(before: Row | null, after: Row | null, known: string[]): EditChange[] {
  const skip = new Set([...known, 'id', 'user_id', 'updated_at']);
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].filter((k) => !skip.has(k));
  return diffFields(before, after, keys.map((k) => ({ key: k, label: k })));
}

// id を持つ項目の一覧（スキル・資格・職務経歴）を比べる
function diffList(
  before: unknown, after: unknown, name: string, fields: FieldDef[], titleOf: (item: Row) => string,
): EditChange[] {
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => obj(x) ?? {}) : []);
  const keyOf = (item: Row, i: number) => (typeof item.id === 'string' && item.id ? item.id : `#${i}`);
  const b = new Map(list(before).map((x, i) => [keyOf(x, i), x]));
  const a = new Map(list(after).map((x, i) => [keyOf(x, i), x]));
  const summary = (item: Row) => fields.map((f) => (f.format ?? plain)(item[f.key])).filter(Boolean).join(' / ');
  const out: EditChange[] = [];
  for (const [k, item] of b) {
    const next = a.get(k);
    if (!next) {
      out.push({ label: `${name}を削除`, before: summary(item) || EMPTY });
      continue;
    }
    const title = titleOf(next) || titleOf(item);
    out.push(...diffFields(item, next, fields, `${name}${title ? `「${title}」` : ''}の`));
  }
  for (const [k, item] of a) {
    if (!b.has(k)) out.push({ label: `${name}を追加`, after: summary(item) || EMPTY });
  }
  return out;
}

const ATTENDANCE_FIELDS: FieldDef[] = [
  { key: 'work_date', label: '日付', format: fmtDate, inSubject: true },
  { key: 'type', label: '種別', format: labelOf(ATTENDANCE_TYPE_LABELS) },
  { key: 'transfer_half_work', label: '半日の振替休日出勤', format: yesNo, omitAlone: 'いいえ' },
  { key: 'transfer_date', label: '振替休日', format: fmtDate },
  { key: 'transfer_date2', label: '振替休日（2回目）', format: fmtDate },
  { key: 'work_location', label: '勤務区分', format: labelOf(WORK_LOCATION_LABELS), omitAlone: WORK_LOCATION_LABELS.site },
  { key: 'kisha_switch_time', label: '現場と自社の切替時刻' },
  { key: 'clock_in', label: '出勤時間' },
  { key: 'clock_out', label: '退勤時間' },
  { key: 'break_minutes', label: '休憩時間', format: (v) => (v == null || v === '' ? '' : `${v}分`) },
  { key: 'custom_start_time', label: 'この日の基準 出勤時間' },
  { key: 'custom_end_time', label: 'この日の基準 退勤時間' },
  { key: 'work_from_home', label: '在宅勤務', format: yesNo, omitAlone: 'いいえ' },
  { key: 'no_transport', label: '交通費なし', format: yesNo, omitAlone: 'いいえ' },
  { key: 'notes', label: '備考' },
];

const TRANSPORT_FIELDS: FieldDef[] = [
  { key: 'trip_date', label: '日付', format: fmtDate, inSubject: true },
  { key: 'destination', label: '行先' },
  { key: 'from_place', label: '出発地点' },
  { key: 'to_place', label: '到着地点' },
  { key: 'trip_type', label: '往復 / 片道', format: labelOf(TRIP_TYPE_LABELS) },
  { key: 'amount', label: '金額', format: (v) => (v == null || v === '' ? '' : `${Number(v).toLocaleString('ja-JP')}円`) },
  { key: 'notes', label: '備考' },
];

function fmtLeaveEntries(v: unknown): string {
  if (!Array.isArray(v)) return '';
  return v.map((x) => {
    const e = obj(x) ?? {};
    const reason = str(e.reason).trim();
    return `${fmtShortDate(e.date)} ${labelOf(LEAVE_LABELS)(e.leaveType)}${reason ? `（${reason}）` : ''}`;
  }).join('、');
}

const LEAVE_FIELDS: FieldDef[] = [
  { key: 'application_date', label: '申請日', format: fmtDate, inSubject: true },
  { key: 'date_entries', label: '取得日', format: fmtLeaveEntries },
  { key: 'reason', label: '理由' },
  { key: 'name', label: '氏名' },
];

const LATE_EARLY_FIELDS: FieldDef[] = [
  { key: 'application_date', label: '申請日', format: fmtDate },
  { key: 'kind', label: '種別', inSubject: true },
  { key: 'target_date', label: '対象日', format: fmtDate, inSubject: true },
  { key: 'scheduled_time', label: '本来の時刻' },
  { key: 'actual_time', label: '実際の時刻' },
  { key: 'reason', label: '理由' },
  { key: 'name', label: '氏名' },
];

const yenText = (v: unknown) => (v == null || v === '' ? '' : `${Number(v).toLocaleString('ja-JP')}円`);

const EXPENSE_ITEM_FIELDS: FieldDef[] = [
  { key: 'date', label: '購入日', format: fmtDate },
  { key: 'item', label: '品名' },
  { key: 'payee', label: '支払先' },
  { key: 'amount', label: '金額', format: yenText },
  { key: 'reason', label: '事由' },
];

// 経費精算書: 明細は行ごと、領収書の写真は枚数の増減だけを出す
function diffExpense(before: Row | null, after: Row | null): EditChange[] {
  const count = (r: Row | null) => (r && Array.isArray(r.receipts) ? r.receipts.length : 0);
  const receipts: EditChange[] = [];
  if (before && after) {
    if (JSON.stringify(before.receipts) !== JSON.stringify(after.receipts)) {
      receipts.push({ label: '領収書の写真', before: `${count(before)}枚`, after: `${count(after)}枚` });
    }
  } else if (after && count(after) > 0) {
    receipts.push({ label: '領収書の写真', after: `${count(after)}枚` });
  } else if (before && count(before) > 0) {
    receipts.push({ label: '領収書の写真', before: `${count(before)}枚` });
  }
  return [
    ...diffFields(before, after, [{ key: 'application_date', label: '申請日', format: fmtDate }]),
    ...diffList(before?.items, after?.items, '明細', EXPENSE_ITEM_FIELDS, (i) => str(i.item)),
    ...diffFields(before, after, [{ key: 'notes', label: '備考' }, { key: 'name', label: '氏名' }]),
    ...receipts,
  ];
}

const WEEK_FIELD_LABELS: Record<keyof typeof EMPTY_WEEK, string> = {
  tools: '開発言語/ツール/作業工程',
  conditionFirst: '前半の体調',
  reasonFirst: '前半の理由',
  conditionSecond: '後半の体調',
  reasonSecond: '後半の理由',
  goodPoints: '良かった点',
  badPoints: '悪かった点',
  notes: 'その他（気づいた点等）',
};
const WEEK_FIELDS: FieldDef[] = (Object.keys(WEEK_FIELD_LABELS) as (keyof typeof EMPTY_WEEK)[])
  .map((k) => ({ key: k, label: WEEK_FIELD_LABELS[k] }));

function diffWorkReport(before: Row | null, after: Row | null): EditChange[] {
  // 追加・削除は、空の週（体調の初期値「○」だけ）との違いを出す
  const weeks = (r: Row | null) => (r && Array.isArray(r.weeks) ? r.weeks.map((w) => obj(w) ?? {}) : []);
  const b = weeks(before);
  const a = weeks(after);
  const out: EditChange[] = [];
  const n = Math.max(b.length, a.length);
  for (let i = 0; i < n; i++) {
    const label = `${WEEK_LABELS[i] ?? `第${i + 1}週`}の`;
    const changes = diffFields(b[i] ?? { ...EMPTY_WEEK }, a[i] ?? { ...EMPTY_WEEK }, WEEK_FIELDS, label);
    // 追加なら変更後だけ、削除なら変更前だけを出す（初期値のままの欄は上の比べ方で出ない）
    out.push(...changes.map((c) => (before && after ? c
      : before ? { label: c.label, before: c.before } : { label: c.label, after: c.after })));
  }
  out.push(...diffFields(before, after, [{ key: 'summary', label: '総括' }]));
  return out;
}

const PROFILE_FIELDS: FieldDef[] = [
  { key: 'name', label: '氏名' }, { key: 'age', label: '年齢' }, { key: 'address', label: '住所' },
  { key: 'company', label: '所属会社' }, { key: 'totalExperience', label: '経験年数' },
  { key: 'nearestStation', label: '最寄駅' }, { key: 'selfPR', label: '自己PR' },
];
const SKILL_FIELDS: FieldDef[] = [
  { key: 'category', label: 'カテゴリ' }, { key: 'skillName', label: 'スキル名' }, { key: 'experienceYears', label: '経験年数' },
];
const CERT_FIELDS: FieldDef[] = [{ key: 'name', label: '資格名称' }, { key: 'acquiredDate', label: '取得年月' }];
const WORK_HISTORY_FIELDS: FieldDef[] = [
  { key: 'startDate', label: '開始年月' }, { key: 'endDate', label: '終了年月' }, { key: 'duration', label: '期間' },
  { key: 'clientType', label: '業務内容' }, { key: 'systemName', label: 'システム名' }, { key: 'machine', label: '機種' },
  { key: 'os', label: 'OS' }, { key: 'db', label: 'DB' }, { key: 'languages', label: '言語' },
  { key: 'tools', label: '主要ツール' }, { key: 'role', label: '役割' }, { key: 'workProcess', label: '作業工程' },
];

function diffSkill(before: Row | null, after: Row | null): EditChange[] {
  return [
    ...diffFields(obj(before?.profile) ?? (before ? {} : null), obj(after?.profile) ?? (after ? {} : null), PROFILE_FIELDS, 'プロフィールの'),
    ...diffList(before?.skills, after?.skills, 'スキル', SKILL_FIELDS, (s) => str(s.skillName)),
    ...diffList(before?.certifications, after?.certifications, '資格', CERT_FIELDS, (c) => str(c.name)),
    ...diffList(before?.work_history, after?.work_history, '職務経歴', WORK_HISTORY_FIELDS,
      (w) => str(w.systemName) || str(w.clientType) || str(w.startDate)),
  ];
}

interface TableDef {
  label: string;
  subject(row: Row): string;
  diff(before: Row | null, after: Row | null): EditChange[];
}

const simple = (label: string, subject: (row: Row) => string, fields: FieldDef[]): TableDef => ({
  label, subject,
  diff: (b, a) => [...diffFields(b, a, fields), ...diffRest(b, a, fields.map((f) => f.key))],
});

const TABLES: Record<string, TableDef> = {
  attendance_records: simple('勤怠', (r) => fmtDate(r.work_date), ATTENDANCE_FIELDS),
  paid_leave_settings: simple('有給残日数', (r) => `${fmtYearMonth(r)}の月初`, [
    { key: 'total_days', label: '有給残日数', format: (v) => (v == null || v === '' ? '' : `${Number(v)}日`) },
  ]),
  transport_records: simple('交通費', (r) => [fmtDate(r.trip_date), str(r.destination)].filter(Boolean).join(' '), TRANSPORT_FIELDS),
  leave_applications: simple('休暇申請書', (r) => `${fmtDate(r.application_date)}の申請`, LEAVE_FIELDS),
  late_early_applications: simple('遅刻早退申請書', (r) => `${fmtDate(r.target_date)}の${str(r.kind)}`, LATE_EARLY_FIELDS),
  expense_applications: {
    label: '経費精算書', subject: (r) => `${fmtDate(r.application_date)}の申請`,
    diff: (b, a) => [
      ...diffExpense(b, a),
      ...diffRest(b, a, ['application_date', 'items', 'notes', 'name', 'receipts']),
    ],
  },
  work_reports: {
    label: '作業報告書', subject: fmtYearMonth,
    diff: (b, a) => [...diffWorkReport(b, a), ...diffRest(b, a, ['year', 'month', 'weeks', 'summary'])],
  },
  skill_sheets: {
    label: 'スキル表', subject: () => '',
    diff: (b, a) => [...diffSkill(b, a), ...diffRest(b, a, ['profile', 'skills', 'certifications', 'work_history'])],
  },
};

export function describeEditLog(log: EditLog): EditLogView {
  const def = TABLES[log.table];
  const row = log.newData ?? log.oldData ?? {};
  if (!def) return { docLabel: log.table, subject: '', changes: diffRest(log.oldData, log.newData, []) };
  const changes = def.diff(log.oldData, log.newData);
  // 一覧の並び順だけを変えたときなど、項目ごとの違いとして出せない変更
  if (changes.length === 0) changes.push({ label: '細かな変更（並び順など）' });
  // 見出しは変更後（削除なら削除前）の内容。日付などを変えたときは、変更前後が項目の行に出る
  return { docLabel: def.label, subject: def.subject(row), changes };
}
