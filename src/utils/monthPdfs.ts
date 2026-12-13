/**
 * monthPdfs.ts — 月の書類のPDFを作る（ダウンロード画面と、提出画面の「PDFで確認」で共有）
 *
 * ・いま開いているデータ（自分、またはリーダー・管理者が開いたメンバー）の書類を作る
 * ・勤務表は、提出用の勤務表と、時間の内訳を細かく載せた勤務表(計算用)の2件を作る
 * ・氏名・社員番号・苗字は、管理者が「ユーザー管理」で設定した内容を使う（申請書も申請ごとの氏名ではなくこちら）
 * ・本人欄（休暇・遅刻早退申請書: 本人 / 交通費精算書・経費精算書: 本人印）には本人の印鑑を押す（本人が決めた文字。決めていなければ苗字）
 * ・確認済み・承認済みの書類は、確認の欄（勤務表: 確認印 / 休暇・遅刻早退申請書: 確認 / 交通費精算書: 検印）に
 *   確認した人の印鑑を押す（経費精算書も検印）。承認済みの書類は、承認欄に承認した人の印鑑も押す（未提出・確認前なら空）
 * ・作ったPDFは保存せずに返す（保存するか画面に表示するかは呼び出す側が決める）
 */
import type { AttendanceRecord, PaidLeaveSettings, WorkSettings } from '../types/attendance';
import type { TransportRecord } from '../types/transport';
import { LEAVE_LABELS, calcLeaveDays, leaveEntryReason } from '../types/application';
import type { DocKey } from '../types/document';
import { loadUserProfile, loadSkillEntries, loadCertifications, loadWorkHistory, sealTextOf } from './storage';
import type { SealTexts } from './seal';
import { buildMonthDocs } from './monthDocs';
import { printMonthlyAttendancePDF } from './attendancePdf';
import { printWorkReport } from './pdf';
import { printLeaveApplication, printLateEarlyApplication } from './applicationPdf';
import { printTransportPDF } from './transportPdf';
import { printExpenseApplication } from './expensePdf';
import { printSkillSheet, printWorkHistory } from './skillPdf';
import { skillAutoInfo } from './skillAuto';
import { collectPdfs } from './pdfOutput';
import { sortWorkHistory } from './workHistory';
import { loadSummary } from './workReport';
import { approverOf, confirmerOf, getSubmissionState } from './submissions';

export interface MonthPdfSource {
  records: AttendanceRecord[];
  transportRecords: TransportRecord[];
  workSettings: WorkSettings;
  paidLeaveSettings: PaidLeaveSettings[];
}

// year 年 month 月の docs の書類のPDFを作る（休暇申請書・遅早退申請書は申請ごとに1件）
export function makeMonthPdfs(
  year: number, month: number, docs: Iterable<DocKey>,
  { records, transportRecords, workSettings, paidLeaveSettings }: MonthPdfSource,
): Promise<File[]> {
  const targets = new Set(docs);
  const p = loadUserProfile();
  const {
    monthPrefix, leaveApplications, lateEarlyApplications, expenseApplications, reportName, plRemaining, reportWeeks, skillProfile, skillName,
  } = buildMonthDocs(year, month, records, transportRecords, workSettings, paidLeaveSettings);

  const subs = getSubmissionState().items;
  const seals = (doc: DocKey): SealTexts => ({
    self: sealTextOf(p),
    approver: approverOf(subs, doc, year, month),
    confirmer: confirmerOf(subs, doc, year, month),
  });

  return collectPdfs(async () => {
    if (targets.has('attendance')) {
      await printMonthlyAttendancePDF(
        records, workSettings, year, month, plRemaining, p.employeeId, p.lastName, reportName, seals('attendance'),
      );
    }

    if (targets.has('transport')) {
      await printTransportPDF(transportRecords, year, month, p.employeeId, p.lastName, reportName, seals('transport'));
    }

    if (targets.has('leave')) {
      const batches = leaveApplications.filter((b) => b.dateEntries.some((e) => e.date.startsWith(monthPrefix)));
      for (const batch of batches) {
        const entriesInMonth = batch.dateEntries.filter((e) => e.date.startsWith(monthPrefix));
        await printLeaveApplication({
          applicationDate: batch.applicationDate,
          name: reportName || batch.name,
          dateEntries: entriesInMonth.map((e) => ({
            date: e.date, leaveLabel: LEAVE_LABELS[e.leaveType], reason: leaveEntryReason(batch, e),
          })),
          leaveDays: calcLeaveDays(entriesInMonth),
        }, p.employeeId, p.lastName, seals('leave'));
      }
    }

    if (targets.has('lateEarly')) {
      const apps = lateEarlyApplications.filter((r) => r.targetDate.startsWith(monthPrefix));
      for (const rec of apps) {
        await printLateEarlyApplication({
          applicationDate: rec.applicationDate,
          name: reportName || rec.name,
          type: rec.type,
          targetDate: rec.targetDate,
          scheduledTime: rec.scheduledTime,
          actualTime: rec.actualTime,
          reason: rec.reason,
        }, p.employeeId, p.lastName, seals('lateEarly'));
      }
    }

    if (targets.has('expense')) {
      // 申請日がその月の経費精算書を、申請日の順に1件ずつ（領収書の写真はデータベースから読み込む）
      const apps = expenseApplications
        .filter((a) => a.applicationDate.startsWith(monthPrefix))
        .sort((a, b) => a.applicationDate.localeCompare(b.applicationDate) || a.id.localeCompare(b.id));
      const seen = new Map<string, number>();
      for (const app of apps) {
        const n = (seen.get(app.applicationDate) ?? 0) + 1;
        seen.set(app.applicationDate, n);
        await printExpenseApplication(
          { applicationDate: app.applicationDate, name: reportName || app.name, items: app.items, notes: app.notes },
          app.receipts, p.employeeId, p.lastName, seals('expense'), n > 1 ? `-${n}` : '',
        );
      }
    }

    if (targets.has('workReport')) {
      await printWorkReport(year, month, reportName, reportWeeks, p.employeeId, p.lastName, loadSummary(year, month));
    }

    if (targets.has('skillSheet')) {
      // 氏名・年齢・勤務年数は「ユーザー管理」の氏名・生年月日・入社日から（年齢・勤務年数は作った日の時点）
      await printSkillSheet(
        skillAutoInfo(skillName, p), skillProfile, loadSkillEntries(), loadCertifications(), p.employeeId, p.lastName,
      );
    }

    if (targets.has('workHistory')) {
      await printWorkHistory(skillName, sortWorkHistory(loadWorkHistory()), p.employeeId, p.lastName);
    }
  });
}
