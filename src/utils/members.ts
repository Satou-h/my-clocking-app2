/**
 * members.ts — 管理者のユーザー管理（アカウントの作成・社員情報と役割の設定・パスワードの変更）
 *
 * ・社員番号・苗字・名前は管理者がここで決める。勤務表などの書類の氏名・ファイル名・印鑑はこの内容を使い、
 *   本人の画面（設定・各書類の画面）では変えられない
 * ・生年月日・入社日も管理者がここで決める。スキル表の年齢・勤務年数はこの内容から自動で出す
 * ・リーダー・管理者は全員の提出物を確認できるため、メンバーごとのリーダーは設定しない
 * ・一覧の取得と役割の変更は、データベースの関数（admin_list_members / admin_set_member）で行う
 * ・アカウントの作成・社員情報の変更・ほかの人のパスワードの変更は秘密鍵が必要なため、
 *   Edge Function（supabase/functions/admin-create-user / admin-update-member / admin-set-password）で行う
 * ・どれも管理者かどうかをデータベース・Edge Function の側で確かめる（画面で隠すだけに頼らない）
 */
import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from '@supabase/supabase-js';
import { supabase } from './supabase';

export type MemberRole = 'member' | 'manager' | 'admin';

export const ROLE_LABELS: Record<MemberRole, string> = { member: '一般', manager: 'リーダー', admin: '管理者' };
export const ROLES: MemberRole[] = ['member', 'manager', 'admin'];

export interface Member {
  userId: string;
  email: string;
  role: MemberRole;
  employeeId: string;
  lastName: string;
  fullName: string;
  birthDate: string; // YYYY-MM-DD（未設定は空）
  hireDate: string;  // YYYY-MM-DD（未設定は空）
  // 提出不要（管理だけで書類を出さない人）。「メンバーの提出」の一覧などから外す
  submissionExempt: boolean;
  lastSignInAt: string | null;
}

const asRole = (v: unknown): MemberRole => (v === 'manager' || v === 'admin' ? v : 'member');

function dbErrorText(e: { message: string; code?: string }): string {
  if (!e.code && /fetch|network|load failed/i.test(e.message)) return 'サーバーに接続できません。通信状態を確認してください';
  return e.message;
}

// ログイン中の人の役割（わからないときは null）
export async function fetchMyRole(): Promise<MemberRole | null> {
  const { data: { session } } = await supabase.auth.getSession();
  const uid = session?.user.id;
  if (!uid) return null;
  const { data, error } = await supabase.from('org_members').select('role').eq('user_id', uid).maybeSingle();
  if (error || !data) return null;
  return asRole(data.role);
}

export async function listMembers(): Promise<Member[]> {
  const { data, error } = await supabase.rpc('admin_list_members');
  if (error) throw new Error(dbErrorText(error));
  return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    userId: String(r.user_id),
    email: String(r.email ?? ''),
    role: asRole(r.role),
    employeeId: String(r.employee_id ?? ''),
    lastName: String(r.last_name ?? ''),
    fullName: String(r.full_name ?? ''),
    birthDate: typeof r.birth_date === 'string' ? r.birth_date : '',
    hireDate: typeof r.hire_date === 'string' ? r.hire_date : '',
    submissionExempt: r.submission_exempt === true,
    lastSignInAt: typeof r.last_sign_in_at === 'string' ? r.last_sign_in_at : null,
  }));
}

// 役割を変える（p_manager はデータベースの関数の互換のために残っている引数で、使われない）
export async function setRole(userId: string, role: MemberRole): Promise<void> {
  const { error } = await supabase.rpc('admin_set_member', { p_user: userId, p_role: role, p_manager: null });
  if (error) throw new Error(dbErrorText(error));
}

// 提出不要かどうかを変える（データベースの関数 admin_set_submission_exempt。管理者だけ）
export async function setSubmissionExempt(userId: string, exempt: boolean): Promise<void> {
  const { error } = await supabase.rpc('admin_set_submission_exempt', { p_user: userId, p_exempt: exempt });
  if (error) {
    // 関数がまだないデータベース（SQL を当てる前）
    if (error.code === 'PGRST202' || error.code === '42883') {
      throw new Error('データベースが「提出不要」の設定に対応していません。管理者にデータベースの更新を依頼してください');
    }
    throw new Error(dbErrorText(error));
  }
}

// 苗字と名前の区切り（全角スペース。Edge Function と同じ）
const NAME_SEPARATOR = String.fromCharCode(0x3000);

// 苗字と名前から氏名を作る（Edge Function と同じ形）
export function joinFullName(lastName: string, firstName: string): string {
  const l = lastName.trim(), f = firstName.trim();
  return f ? l + NAME_SEPARATOR + f : l;
}

// Edge Function を呼び、失敗したら関数が返した説明（なければ fallback）で例外にする
async function invokeAdminFunction(name: string, body: Record<string, unknown>, fallback: string): Promise<unknown> {
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (error) {
    if (error instanceof FunctionsHttpError) {
      let message: string | null = null;
      try {
        const res = await (error.context as Response).json();
        if (res && typeof res.error === 'string') message = res.error;
      } catch { /* 本文が読めないときは fallback を使う */ }
      throw new Error(message ?? fallback);
    }
    if (error instanceof FunctionsFetchError || error instanceof FunctionsRelayError) {
      throw new Error('サーバーに接続できません。通信状態を確認してください');
    }
    throw new Error(error.message);
  }
  return data;
}

// 氏名から名前（苗字のあと）を取り出す（社員情報を変える欄に入れるため）
export function firstNameOf(fullName: string, lastName: string): string {
  const full = fullName.trim(), last = lastName.trim();
  if (last && full.startsWith(last)) return full.slice(last.length).trim();
  const parts = full.split(/\s+/);
  return parts.length > 1 ? parts.slice(1).join(' ') : '';
}

// 社員情報（アカウントの作成・変更で送る内容）
export interface MemberProfileInput {
  employeeId: string;
  lastName: string;
  firstName: string;
  birthDate: string; // YYYY-MM-DD（空なら未設定）
  hireDate: string;  // YYYY-MM-DD（空なら未設定）
}

const profileBody = (p: MemberProfileInput) => ({
  employeeId: p.employeeId.trim(), lastName: p.lastName.trim(), firstName: p.firstName.trim(),
  birthDate: p.birthDate.trim(), hireDate: p.hireDate.trim(),
});

// 生年月日・入社日の確認（送る前に画面で知らせる。Edge Function でも同じ確認をする）。問題がなければ null
export function checkProfileDates(birthDate: string, hireDate: string, today = new Date()): string | null {
  const t = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  if (birthDate && birthDate > t) return '生年月日に今日より後の日付は入れられません';
  if (birthDate && hireDate && hireDate <= birthDate) return '入社日は生年月日より後の日付にしてください';
  return null;
}

// アカウントを作る（確認メールは送らない）。作ったユーザーの ID を返す
// 社員番号・苗字・名前は本人のプロフィールに入り、書類の氏名・ファイル名に使う。印鑑も苗字から作られる
// 生年月日・入社日はスキル表の年齢・勤務年数に使う
export async function createAccount(email: string, password: string, profile: MemberProfileInput): Promise<string> {
  const data = await invokeAdminFunction(
    'admin-create-user',
    { email, password, ...profileBody(profile) },
    'アカウントを作れませんでした',
  );
  const userId = (data as { userId?: unknown } | null)?.userId;
  if (typeof userId !== 'string') throw new Error('アカウントを作れませんでした');
  return userId;
}

export interface MemberProfile {
  employeeId: string;
  lastName: string;
  fullName: string;
  birthDate: string;
  hireDate: string;
}

// メンバー（自分を含む）の社員番号・苗字・名前・生年月日・入社日を変える（Edge Function admin-update-member）。
// 保存した内容を返す。本人の画面では変えられない。社員番号はほかの人と同じものにはできない
export async function updateMemberProfile(userId: string, profile: MemberProfileInput): Promise<MemberProfile> {
  const data = await invokeAdminFunction(
    'admin-update-member',
    { userId, ...profileBody(profile) },
    '社員情報を変えられませんでした',
  ) as Record<string, unknown> | null;
  return {
    employeeId: String(data?.employeeId ?? ''),
    lastName: String(data?.lastName ?? ''),
    fullName: String(data?.fullName ?? ''),
    birthDate: typeof data?.birthDate === 'string' ? data.birthDate : '',
    hireDate: typeof data?.hireDate === 'string' ? data.hireDate : '',
  };
}

// ほかの人のパスワードを変える（Edge Function admin-set-password。自分のパスワードは設定画面で変える）
export async function setMemberPassword(userId: string, password: string): Promise<void> {
  await invokeAdminFunction('admin-set-password', { userId, password }, 'パスワードを変えられませんでした');
}

// 初期パスワードを作る（読み間違えやすい 0/O・1/l/I などは使わない）
export function generatePassword(length = 10): string {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => chars[b % chars.length]).join('');
}
