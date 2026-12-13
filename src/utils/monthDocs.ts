/**
 * monthDocs.ts — 月末に出力・提出する書類ごとの入力チェック（ダウンロード画面と提出画面で同じものを使う）
 */
import { useState } from 'react';
import type { AttendanceRecord, PaidLeaveSettings, WorkSettings } from '../types/attendance';
import type { TransportRecord } from '../types/transport';
import { DOC_KEYS, DOC_LABELS, type DocKey } from '../types/document';
import {
  loadUserProfile, calcPaidLeaveRemaining, loadLeaveApplications, loadLateEarlyApplications,
  loadSkillProfile, calcSiteWorkMinutes, getWorkLocation, loadExpenseApplications,
} from './storage';
import {
  checkMonthCompleteness, withPaidLeaveCheck, withNameCheck, checkWorkReport, checkSkillSheet, checkExpenseApplications,
  type DocCompleteness,
} from './completeness';
import { loadAllWeeks, loadName } from './workReport';
import { isWorkType } from './summary';

export interface MonthDocItem {
  key: DocKey;
  label: string;
  doc: DocCompleteness;
}

// 書類の入力状況の表示
export function docStatusLabel(doc: DocCompleteness): string {
  if (!doc.required) return '対象なし（不要）';
  if (doc.complete) return '入力完了';
  const hasMissing = doc.missingDates.length > 0;
  const hasExtra = doc.extraDates.length > 0;
  if (hasMissing && hasExtra) return '入力未完了・不要なデータあり';
  if (hasExtra) return '不要なデータあり';
  if (!hasMissing && doc.issues.length > 0) return '不備あり';
  return '入力未完了';
}

// 現場の総勤務時間の検算（入力がなければ判定しない）
export function useWorkTimeCheck(totalWorkMins: number) {
  const [hours, setHours] = useState('');
  const [mins, setMins] = useState('');
  const filled = hours !== '' || mins !== '';
  const enteredMins = filled ? (parseInt(hours) || 0) * 60 + (parseInt(mins) || 0) : null;
  const passed = enteredMins === null || enteredMins === totalWorkMins;
  return { hours, mins, setHours, setMins, filled, passed };
}

export type WorkTimeCheck = ReturnType<typeof useWorkTimeCheck>;

// 書類ごとの入力状況と、PDFの作成・検算に使うデータ
export function buildMonthDocs(
  year: number,
  month: number,
  records: AttendanceRecord[],
  transportRecords: TransportRecord[],
  workSettings: WorkSettings,
  paidLeaveSettings: PaidLeaveSettings[],
) {
  const leaveApplications = loadLeaveApplications();
  const lateEarlyApplications = loadLateEarlyApplications();
  const expenseApplications = loadExpenseApplications();

  const completeness = checkMonthCompleteness(
    year, month, records, transportRecords,
    leaveApplications, lateEarlyApplications, workSettings,
  );

  // 氏名は管理者が「ユーザー管理」で設定したもの（勤務表・交通費・作業報告書・申請書に印字する）
  const reportName = loadName();

  const plRemaining = calcPaidLeaveRemaining(records, paidLeaveSettings, year, month);
  const attendance = withNameCheck(withPaidLeaveCheck(completeness.attendance, month, plRemaining), reportName);
  const transport = withNameCheck(completeness.transport, reportName);

  const reportWeeks = loadAllWeeks(year, month);
  const workReport = checkWorkReport(reportWeeks, reportName);

  // スキル表の氏名も同じ氏名（スキル表で以前入力した氏名は使わない）。年齢・勤務年数は生年月日・入社日から出す
  const skillProfile = loadSkillProfile();
  const skillName = reportName;
  const skillSheet = checkSkillSheet(skillName, loadUserProfile());
  const workHistory = checkSkillSheet(skillName);

  const docs: Record<DocKey, DocCompleteness> = {
    attendance,
    transport,
    // 申請書は出すものがある月だけ氏名を確かめる
    leave: completeness.leaveApplication.required
      ? withNameCheck(completeness.leaveApplication, reportName) : completeness.leaveApplication,
    lateEarly: completeness.lateEarlyApplication.required
      ? withNameCheck(completeness.lateEarlyApplication, reportName) : completeness.lateEarlyApplication,
    expense: (() => {
      const doc = checkExpenseApplications(expenseApplications, year, month);
      return doc.required ? withNameCheck(doc, reportName) : doc;
    })(),
    workReport,
    skillSheet,
    workHistory,
  };
  const items: MonthDocItem[] = DOC_KEYS.map((key) => ({ key, label: DOC_LABELS[key], doc: docs[key] }));

  // 月次総勤務時間（検算に使用）
  const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
  const monthWorkRecords = records.filter(
    (r) => r.date.startsWith(monthPrefix) && isWorkType(r.type) && r.clockIn && r.clockOut,
  );
  // 帰社した時間は現場勤務時間に含めない
  const totalWorkMins = monthWorkRecords.reduce((acc, r) => acc + calcSiteWorkMinutes(r), 0);

  // 帰社の件数（表示用）
  const kishaDayCount = monthWorkRecords.filter((r) => getWorkLocation(r) === 'kisha').length;
  const halfKishaCount = monthWorkRecords.filter((r) => {
    const loc = getWorkLocation(r);
    return loc === 'am_kisha' || loc === 'pm_kisha';
  }).length;
  const kishaSummary = [
    kishaDayCount > 0 ? `終日帰社 ${kishaDayCount}日` : '',
    halfKishaCount > 0 ? `午前/午後帰社 ${halfKishaCount}日` : '',
  ].filter(Boolean).join('・');

  return {
    items,
    monthPrefix,
    leaveApplications,
    lateEarlyApplications,
    expenseApplications,
    reportName,
    plRemaining,
    reportWeeks,
    skillProfile,
    skillName,
    totalWorkMins,
    kishaSummary,
  };
}
