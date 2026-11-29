/**
 * skillAuto.ts — スキル表の氏名・年齢・勤務年数（本人は入力せず、管理者が「ユーザー管理」で設定した内容から出す）
 *
 * ・氏名: 勤務表などと同じ氏名（profiles.full_name）
 * ・年齢: 生年月日（profiles.birth_date）から、今日の時点の満年齢
 * ・勤務年数: 入社日（profiles.hire_date）から今日までの年数と月数（満了した月まで数える）
 * ・PDF を作った日の時点で計算する（保存はしない）
 */
import type { UserProfile } from './storage';

export interface SkillAutoInfo {
  name: string;
  age: string;            // 例: "23"（未設定・計算できないときは空）
  serviceLength: string;  // 例: "4年9ヶ月"（未設定・入社前のときは空）
}

// 'YYYY-MM-DD' を年・月・日に分ける（実在しない日付は null）
function parseDate(v: string | undefined): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((v ?? '').trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return { y, m: mo, d };
}

const daysInMonth = (y: number, m: number) => new Date(y, m, 0).getDate();

// 満年齢（誕生日の当日に1つ増える）。未設定・生まれる前なら null
export function calcAge(birthDate: string | undefined, today = new Date()): number | null {
  const b = parseDate(birthDate);
  if (!b) return null;
  const ty = today.getFullYear(), tm = today.getMonth() + 1, td = today.getDate();
  let age = ty - b.y;
  if (tm < b.m || (tm === b.m && td < b.d)) age -= 1;
  return age >= 0 ? age : null;
}

// 入社日から今日までの満了した月数。未設定・入社前なら null
// （入社日が31日で今月が30日までのときなどは、月末を過ぎたら1ヶ月とする）
export function calcServiceMonths(hireDate: string | undefined, today = new Date()): number | null {
  const h = parseDate(hireDate);
  if (!h) return null;
  const ty = today.getFullYear(), tm = today.getMonth() + 1, td = today.getDate();
  let months = (ty - h.y) * 12 + (tm - h.m);
  if (td < Math.min(h.d, daysInMonth(ty, tm))) months -= 1;
  return months >= 0 ? months : null;
}

// 勤務年数の表示（例: "4年9ヶ月" / "4年" / "9ヶ月" / "1ヶ月未満"）
export function formatServiceLength(months: number | null): string {
  if (months === null) return '';
  if (months === 0) return '1ヶ月未満';
  const years = Math.floor(months / 12), rest = months % 12;
  if (years > 0 && rest > 0) return `${years}年${rest}ヶ月`;
  if (years > 0) return `${years}年`;
  return `${rest}ヶ月`;
}

// いま開いているデータ（自分、またはリーダー・管理者が開いたメンバー）の氏名・年齢・勤務年数
export function skillAutoInfo(name: string, profile: UserProfile, today = new Date()): SkillAutoInfo {
  const age = calcAge(profile.birthDate, today);
  return {
    name: name.trim(),
    age: age === null ? '' : String(age),
    serviceLength: formatServiceLength(calcServiceMonths(profile.hireDate, today)),
  };
}

// 生年月日・入社日の表示（例: "1998年4月1日"。未設定なら空）
export function fmtJaDate(v: string | undefined): string {
  const d = parseDate(v);
  return d ? `${d.y}年${d.m}月${d.d}日` : '';
}

// 入社日が今日より後か（入社前は勤務年数が出ない）
export function isBeforeHire(hireDate: string | undefined, today = new Date()): boolean {
  return !!parseDate(hireDate) && calcServiceMonths(hireDate, today) === null;
}
