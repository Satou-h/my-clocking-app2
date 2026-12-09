/**
 * review.ts — リーダー・管理者が見る「メンバーの提出」（メンバーの一覧と提出状況）
 *
 * ・リーダー・管理者とも、自分以外の全員が対象（読める範囲はデータベースの RLS でも同じに制限している）
 * ・メンバーのデータを開いて修正する処理は cloudSync.ts（openMemberData / closeMemberData）
 * ・読み込んだ一覧は画面とメニューの件数（対応待ちの人数）で共有する（端末には保存しない）
 */
import { useSyncExternalStore } from 'react';
import { supabase } from './supabase';
import { findSubmission, parseSubmission, type Submission } from './submissions';
import { DOC_KEYS, type DocKey } from '../types/document';

export interface ReviewMember {
  userId: string;
  employeeId: string;
  lastName: string;
  fullName: string;
  // 提出不要（管理だけで書類を出さない人）。「ユーザー管理」で管理者が決める
  submissionExempt: boolean;
  submissions: Submission[];
}

export function memberName(m: Pick<ReviewMember, 'fullName' | 'lastName'>): string {
  return m.fullName.trim() || m.lastName.trim() || '（氏名未設定）';
}

function dbErrorText(e: { message: string; code?: string }): string {
  if (!e.code && /fetch|network|load failed/i.test(e.message)) return 'サーバーに接続できません。通信状態を確認してください';
  return e.message;
}

export async function listReviewMembers(): Promise<ReviewMember[]> {
  const { data: { session } } = await supabase.auth.getSession();
  const me = session?.user.id;
  if (!me) throw new Error('ログインしてください');

  // リーダー・管理者は全員の行が読める（一般は自分の行だけ）
  const firstMembers = await supabase.from('org_members').select('user_id,submission_exempt');
  // 提出不要の列がないデータベースでは、全員を提出が必要な人として読む
  const { data: rows, error } = firstMembers.error?.code === '42703'
    ? await supabase.from('org_members').select('user_id')
    : firstMembers;
  if (error) throw new Error(dbErrorText(error));
  const memberRows = (rows ?? []) as { user_id: string; submission_exempt?: boolean }[];
  const exemptIds = new Set(memberRows.filter((m) => m.submission_exempt === true).map((m) => m.user_id));
  const ids = memberRows
    .map((m) => m.user_id)
    .filter((id) => id !== me);
  if (ids.length === 0) return [];

  const subQuery = (columns: string) => supabase.from('monthly_submissions').select(columns).in('user_id', ids);
  const base = 'user_id,year,month,doc,status,submitted_at,reviewed_at,review_comment';
  const [profiles, first] = await Promise.all([
    supabase.from('profiles').select('user_id,employee_id,last_name,full_name').in('user_id', ids),
    subQuery(base + ',modified_at,modified_by_name'),
  ]);
  // 修正の記録の列がないデータベースでは、記録なしとして読む
  const subs = first.error?.code === '42703' ? await subQuery(base) : first;
  if (profiles.error) throw new Error(dbErrorText(profiles.error));
  if (subs.error) throw new Error(dbErrorText(subs.error));

  const profileById = new Map(((profiles.data ?? []) as Record<string, string>[]).map((p) => [p.user_id, p]));
  const subRows = (subs.data ?? []) as unknown as Record<string, unknown>[];
  return ids
    .map((id) => {
      const p = profileById.get(id);
      return {
        userId: id,
        employeeId: p?.employee_id ?? '',
        lastName: p?.last_name ?? '',
        fullName: p?.full_name ?? '',
        submissionExempt: exemptIds.has(id),
        submissions: subRows
          .filter((r) => r.user_id === id)
          .map(parseSubmission)
          .filter((s): s is Submission => s !== null),
      };
    })
    .sort((a, b) => a.employeeId.localeCompare(b.employeeId, 'ja') || memberName(a).localeCompare(memberName(b), 'ja'));
}

// ── 読み込んだ一覧（「メンバーの提出」の画面とメニューの件数で共有する） ──

export interface ReviewState {
  // まだ読み込んでいなければ null
  members: ReviewMember[] | null;
  // 読み込めなかったときの説明（前に読み込んだ一覧は残す）
  error: string;
  loading: boolean;
}

const INITIAL: ReviewState = { members: null, error: '', loading: false };
let reviewState: ReviewState = INITIAL;
const listeners = new Set<() => void>();
// 後から始めた読み込みの結果だけを使う
let requestSeq = 0;
let loadedAt = 0;

function setReviewState(next: Partial<ReviewState>) {
  reviewState = { ...reviewState, ...next };
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getReviewState(): ReviewState {
  return reviewState;
}

export function useReviewMembers(): ReviewState {
  return useSyncExternalStore(subscribe, getReviewState);
}

// 一覧を読み込み直す。maxAge（ミリ秒）を渡すと、読み込み中か、その時間内に読み込んでいれば何もしない
export async function refreshReviewMembers(opts: { maxAge?: number } = {}): Promise<void> {
  if (opts.maxAge !== undefined && (reviewState.loading || Date.now() - loadedAt < opts.maxAge)) return;
  const seq = ++requestSeq;
  setReviewState({ loading: true });
  try {
    const members = await listReviewMembers();
    if (seq !== requestSeq) return;
    loadedAt = Date.now();
    setReviewState({ members, error: '', loading: false });
  } catch (e) {
    if (seq !== requestSeq) return;
    setReviewState({ error: e instanceof Error ? e.message : String(e), loading: false });
  }
}

// ログアウトしたときなどに、ほかの人の一覧が残らないようにする
export function clearReviewMembers(): void {
  requestSeq++;
  loadedAt = 0;
  reviewState = INITIAL;
  listeners.forEach((l) => l());
}

// ── 書類ごと・メンバーごとの状態 ──

// この画面での書類の状態
// toConfirm: 確認待ち（提出済み） / toApprove: 承認待ち（確認済み） / rejected: 差し戻し / approved: 承認済み
// missing: 未提出（毎月出す書類で記録なし） / none: 記録なし（月によって不要な書類。未提出か対象なしかは分からない）
export type ReviewCellStatus = 'toConfirm' | 'toApprove' | 'rejected' | 'approved' | 'missing' | 'none';

// 毎月必ず出す書類（記録がなければ「未提出」）
// 休暇申請書・遅早退申請書などは月によって不要で、データベースには不要の記録がないため、記録がなければ「—」とする
export const MONTHLY_REQUIRED_DOCS: readonly DocKey[] = ['attendance', 'transport', 'workReport'];
// 月ごとの書類ではないもの（その月に誰かが提出しているときだけ表の列を出す）
export const OCCASIONAL_DOCS: readonly DocKey[] = ['skillSheet', 'workHistory'];

export function reviewCellStatus(doc: DocKey, s: Submission | undefined): ReviewCellStatus {
  switch (s?.status) {
    case 'submitted': return 'toConfirm';
    case 'confirmed': return 'toApprove';
    case 'rejected': return 'rejected';
    case 'approved': return 'approved';
    default: return MONTHLY_REQUIRED_DOCS.includes(doc) ? 'missing' : 'none';
  }
}

export interface MemberMonthSummary {
  cells: Record<DocKey, ReviewCellStatus>;
  toConfirm: DocKey[];
  toApprove: DocKey[];
  rejected: DocKey[];
  missing: DocKey[];
  // 対応待ち: 確認待ち・承認待ちの書類が1件以上ある
  pending: boolean;
  // 未提出あり: 本人の提出（差し戻し後の出し直しを含む）を待っている書類がある
  waiting: boolean;
  // すべて承認済み: 対応待ちも未提出・差し戻しもない
  allApproved: boolean;
}

export function summarizeMember(m: ReviewMember, year: number, month: number): MemberMonthSummary {
  const cells = Object.fromEntries(
    DOC_KEYS.map((doc) => [doc, reviewCellStatus(doc, findSubmission(m.submissions, doc, year, month))]),
  ) as Record<DocKey, ReviewCellStatus>;
  const docsWith = (status: ReviewCellStatus) => DOC_KEYS.filter((doc) => cells[doc] === status);
  const toConfirm = docsWith('toConfirm');
  const toApprove = docsWith('toApprove');
  const rejected = docsWith('rejected');
  const missing = docsWith('missing');
  const pending = toConfirm.length + toApprove.length > 0;
  const waiting = rejected.length + missing.length > 0;
  return { cells, toConfirm, toApprove, rejected, missing, pending, waiting, allApproved: !pending && !waiting };
}

function isPendingStatus(s: Submission): boolean {
  return s.status === 'submitted' || s.status === 'confirmed';
}

// どの月かを問わず、確認待ち・承認待ちの書類がある人の数（メニューに出す件数）
export function countPendingMembers(members: ReviewMember[]): number {
  return members.filter((m) => m.submissions.some(isPendingStatus)).length;
}

// 指定した月のほかに対応待ちがある月と、その月の対応待ちの人数（新しい月から）
export function otherPendingMonths(
  members: ReviewMember[], year: number, month: number,
): { year: number; month: number; count: number }[] {
  const byMonth = new Map<number, Set<string>>();
  for (const m of members) {
    for (const s of m.submissions) {
      if (!isPendingStatus(s) || (s.year === year && s.month === month)) continue;
      const key = s.year * 100 + s.month;
      const users = byMonth.get(key) ?? new Set<string>();
      users.add(m.userId);
      byMonth.set(key, users);
    }
  }
  return [...byMonth.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([key, users]) => ({ year: Math.floor(key / 100), month: key % 100, count: users.size }));
}
