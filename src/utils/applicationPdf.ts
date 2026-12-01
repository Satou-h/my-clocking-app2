// 休暇申請書・遅刻早退申請書PDF（pdf-lib・A4縦）。交通費精算書・勤務表と同じデザインでそろえる
import { PDFDocument, type PDFImage, type RGB } from 'pdf-lib';
import { LEAVE_LABELS } from '../types/application';
import { getHolidayName } from './holidays';
import { sealImage, type SealTexts } from './seal';
import {
  C, DOW_JA, createPainter, downloadPdf, drawParagraph, embedAppFont, hm, markLeaderSigned, shortTime,
  withPdfFont, writeSignAreas, type Painter,
} from './pdfKit';

export interface LeaveApplicationEntry {
  date: string;
  leaveLabel: string;
  reason: string; // その日の取得理由
}

export interface LeaveApplicationData {
  applicationDate: string;
  name: string;
  dateEntries: LeaveApplicationEntry[];
  leaveDays: number;
}

export interface LateEarlyApplicationData {
  applicationDate: string;
  name: string;
  type: '遅刻' | '早退';
  targetDate: string;
  scheduledTime: string;
  actualTime: string;
  reason: string;
}

const W = 595.28, H = 841.89; // A4 縦
const M = { l: 36, r: 36, t: 30, b: 30 }; // 交通費精算書と同じ余白
const RIGHT = W - M.r;
const SUM_Y = M.t + 70, SUM_H = 46; // 集計の帯
const BAND_W = 56; // 取得理由・理由の左の見出し帯

// "2026-10-23" → "2026年10月23日"
const jpDate = (d: string) => d.replace(/^(\d{4})-0?(\d+)-0?(\d+)$/, '$1年$2月$3日');
// "2026-10-23" → "10/23"
const md = (d: string) => d.replace(/^\d{4}-0?(\d+)-0?(\d+)$/, '$1/$2');
// "2026-10-23" → "10月23日"
const mdJp = (d: string) => d.replace(/^\d{4}-0?(\d+)-0?(\d+)$/, '$1月$2日');
const dowOf = (d: string) => new Date(d + 'T00:00:00').getDay();
// 曜日の色（日曜・祝日は赤、土曜は青）
const dowColor = (d: string): RGB => {
  const dow = dowOf(d);
  return getHolidayName(d) || dow === 0 ? C.sun : dow === 6 ? C.sat : C.ink;
};
// "09:40" → 580（分）。時刻でなければ null
const minutesOf = (t: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
// 0.5 → "0.5"、2 → "2"
const days = (n: number) => String(Math.round(n * 10) / 10);

// 押印欄に押す印鑑（欄の名前 → 画像）
type Signs = Partial<Record<'承認' | '確認' | '本人', PDFImage>>;

// seal: 本人欄に押す印鑑、approverSeal: 承認欄に押す承認した人の印鑑、confirmerSeal: 確認欄に押す確認した人の印鑑
// （どれも PNG の data URL。空なら押さない）
async function createDoc(
  fontBytes: ArrayBuffer | Uint8Array, title: string, seal: string, approverSeal: string, confirmerSeal: string,
) {
  const doc = await PDFDocument.create();
  const font = await embedAppFont(doc, fontBytes);
  doc.setTitle(title);
  const p = createPainter(doc.addPage([W, H]), font);
  const signs: Signs = {
    本人: seal ? await doc.embedPng(seal) : undefined,
    承認: approverSeal ? await doc.embedPng(approverSeal) : undefined,
    確認: confirmerSeal ? await doc.embedPng(confirmerSeal) : undefined,
  };
  if (signs.確認) markLeaderSigned(doc);
  return { doc, p, signs };
}

// 表題・申請日・氏名・押印欄（交通費精算書と同じ並び）
// 本人欄には自分の印鑑、確認済みなら確認欄に確認した人の印鑑、承認済みなら承認欄に承認した人の印鑑を押す
function drawHeader(p: Painter, title: string, name: string, applicationDate: string, signs: Signs) {
  p.txt(title, M.l, M.t + 26, 18, C.primary);
  let x = M.l;
  const metaY = M.t + 50;
  const meta = (label: string, value: string, size: number) => {
    p.txt(label, x, metaY, 7, C.sub); x += p.width(label, 7) + 5;
    p.txt(value, x, metaY, size, C.ink); x += p.width(value, size) + 18;
  };
  meta('申請日', jpDate(applicationDate), 9);
  meta('氏名', name || '　'.repeat(7), 11); // 未入力なら手書きできるよう空けておく
  const stampX = p.stamps(['承認', '確認', '本人'], RIGHT, M.t, 46, 54, signs);
  p.hline(M.l, stampX - 14, M.t + 58, C.primary, 1.2);
}

interface SumStat {
  label: string;
  value: string;
  unit: string;
  w: number;
  zero?: boolean; // 0件など。薄い色で出す
}

// 集計の帯。右端の main（取得日数・遅刻時間）を青く大きく出す
function drawSummary(p: Painter, stats: SumStat[], main: { label: string; value: string; unit: string }) {
  const mainW = RIGHT - M.l - stats.reduce((a, s) => a + s.w, 0);
  p.rect(M.l, SUM_Y, RIGHT - M.l, SUM_H, { stroke: C.line, bw: 0.7 });
  let sx = M.l;
  stats.forEach((s, i) => {
    if (i > 0) p.vline(sx, SUM_Y + 8, SUM_Y + SUM_H - 8, C.line, 0.5);
    p.txt(s.label, sx, SUM_Y + 16, 6.8, C.sub, 'center', s.w);
    const vSize = s.unit ? 13 : 10.5;
    const vw = p.width(s.value, vSize);
    const uw = s.unit ? p.width(s.unit, 7.5) + 1.5 : 0;
    const vx = sx + (s.w - vw - uw) / 2;
    p.txt(s.value, vx, SUM_Y + 35, vSize, s.zero ? C.faint : C.ink);
    if (s.unit) p.txt(s.unit, vx + vw + 1.5, SUM_Y + 35, 7.5, s.zero ? C.faint : C.sub);
    sx += s.w;
  });
  p.rect(sx, SUM_Y, mainW, SUM_H, { fill: C.primarySoft });
  p.txt(main.label, sx, SUM_Y + 16, 6.8, C.primary, 'center', mainW);
  const vw = p.width(main.value, 17);
  const uw = main.unit ? p.width(main.unit, 9) + 2 : 0;
  const vx = sx + (mainW - vw - uw) / 2;
  p.txt(main.value, vx, SUM_Y + 37, 17, C.primary);
  if (main.unit) p.txt(main.unit, vx + vw + 2, SUM_Y + 37, 9, C.primary);
}

// 左に見出し帯、右に自由記入の文（取得理由・理由）。文の量に合わせて高さを決め、下の余白からははみ出さない
function drawTextBox(p: Painter, label: string, text: string, y: number) {
  const x = M.l + BAND_W, w = RIGHT - x;
  const size = 9, pad = 10, lineH = size * 1.5;
  const lines = p.wrap(text.replace(/\s+$/, ''), size, w - pad * 2).length;
  const h = Math.min(Math.max(56, pad * 2 + size + (lines - 1) * lineH + 4), H - M.b - y);
  p.rect(M.l, y, BAND_W, h, { fill: C.primarySoft });
  p.cell(label, M.l, y, BAND_W, h, 8, C.primary, 'center');
  drawParagraph(p, text, x, y, w, h, size, pad);
  p.rect(M.l, y, RIGHT - M.l, h, { stroke: C.lineStrong, bw: 0.7 });
}

export async function buildLeaveApplicationPdf(
  fontBytes: ArrayBuffer | Uint8Array,
  data: LeaveApplicationData,
  seal = '',
  approverSeal = '',
  confirmerSeal = '',
): Promise<Uint8Array> {
  const { applicationDate, name, dateEntries, leaveDays } = data;
  const { doc, p, signs } = await createDoc(
    fontBytes, `休暇申請書 ${jpDate(applicationDate)} ${name}`, seal, approverSeal, confirmerSeal,
  );
  drawHeader(p, '休暇申請書', name, applicationDate, signs);

  const entries = [...dateEntries].sort((a, b) => a.date.localeCompare(b.date));
  const halfLabels = [LEAVE_LABELS.am_leave, LEAVE_LABELS.pm_leave, LEAVE_LABELS.am_transfer_holiday, LEAVE_LABELS.pm_transfer_holiday];
  const dayOf = (label: string) => (halfLabels.includes(label) ? 0.5 : 1);

  // ── 集計 ──────────────────────────────────────────────────────────────────
  const pick = (labels: string[]) => entries.filter(e => labels.includes(e.leaveLabel));
  const full = pick([LEAVE_LABELS.paid_leave]).length;
  const half = pick([LEAVE_LABELS.am_leave, LEAVE_LABELS.pm_leave]).length;
  // 振替休日は日数（午前振休・午後振休は0.5日）
  const transfer = pick([LEAVE_LABELS.transfer_holiday, LEAVE_LABELS.am_transfer_holiday, LEAVE_LABELS.pm_transfer_holiday])
    .reduce((sum, e) => sum + dayOf(e.leaveLabel), 0);
  const first = entries[0]?.date, last = entries[entries.length - 1]?.date;
  drawSummary(p, [
    { label: '取得期間', value: !first ? '—' : first === last ? md(first) : `${md(first)} 〜 ${md(last)}`, unit: '', w: 128 },
    { label: '一日有給', value: String(full), unit: '日', w: 72, zero: full === 0 },
    { label: '半休', value: String(half), unit: '回', w: 72, zero: half === 0 },
    { label: '振替休日', value: days(transfer), unit: '日', w: 72, zero: transfer === 0 },
  ], { label: '取得日数', value: days(leaveDays), unit: '日' });

  // ── 休暇日程（取得日ごとの理由も載せる） ─────────────────────────────────
  const cols = [
    { label: 'No', w: 28 },
    { label: '取得日', w: 92 },
    { label: '区分', w: 76 },
    { label: '日数', w: 48 },
    { label: '理由', w: 0 },
  ];
  cols[cols.length - 1].w = RIGHT - M.l - cols.reduce((a, c) => a + c.w, 0);
  const colX: number[] = [];
  cols.reduce((acc, c) => (colX.push(acc), acc + c.w), M.l);
  const REASON = 4, REASON_PAD = 8;

  const tY = SUM_Y + SUM_H + 16, hH = 20, totalH = 22;
  const bodyTop = tY + hH;
  const avail = H - M.b - totalH - bodyTop; // 日程の行に使える高さ
  const rowCount = Math.max(entries.length, 1);
  const baseH = Math.min(18, avail / rowCount);
  const fs = baseH < 14 ? 7.6 : 8.5;
  const lineH = fs * 1.4;

  // 理由は列の幅で折り返し、行の高さを広げる。ページに収まらなければ折り返す行数を減らす（あふれた分は … で切る）
  const reasonW = cols[REASON].w - REASON_PAD * 2;
  const reasonLines = (maxLines: number) => entries.map((e) => {
    const lines = p.wrap(e.reason.replace(/\s+$/, ''), fs, reasonW);
    const shown = lines.slice(0, maxLines);
    if (lines.length > maxLines) shown[maxLines - 1] = p.fit(shown[maxLines - 1] + '…', fs, reasonW);
    return shown;
  });
  const heightsOf = (lines: string[][]) => lines.map((l) => Math.max(baseH, l.length * lineH + 7));
  let lines = reasonLines(4);
  let heights = heightsOf(lines);
  for (const max of [3, 2, 1]) {
    if (heights.reduce((a, h) => a + h, 0) <= avail) break;
    lines = reasonLines(max);
    heights = heightsOf(lines);
  }

  p.rect(M.l, tY, RIGHT - M.l, hH, { fill: C.primary });
  cols.forEach((c, i) => {
    p.cell(c.label, colX[i], tY, c.w, hH, 7.5, C.white, 'center');
    if (i > 0) p.vline(colX[i], tY + 4, tY + hH - 4, C.white, 0.4, 0.35);
  });

  if (entries.length === 0) {
    p.cell('取得日がありません', M.l, bodyTop, RIGHT - M.l, baseH, 8, C.faint, 'center');
    p.hline(M.l, RIGHT, bodyTop + baseH, C.line, 0.45);
  }
  let y = bodyTop;
  entries.forEach((e, i) => {
    const rowH = heights[i];
    p.hline(M.l, RIGHT, y + rowH, C.line, 0.45);
    p.cell(String(i + 1), colX[0], y, cols[0].w, rowH, 6.8, C.faint, 'right', 8);
    // 日付は右寄せ、曜日をその右に（交通費精算書と同じ）
    const dateW = 46, dateX = colX[1] + (cols[1].w - dateW - 16) / 2;
    p.cell(mdJp(e.date), dateX, y, dateW, rowH, fs, C.ink, 'right', 0);
    p.cell(DOW_JA[dowOf(e.date)], dateX + dateW + 4, y, 12, rowH, fs, dowColor(e.date), 'left', 0);
    const badgeW = 52;
    p.badge(e.leaveLabel, colX[2] + (cols[2].w - badgeW) / 2, y, rowH, 7, C.leaveSoft, C.leave, badgeW);
    p.cell(`${days(dayOf(e.leaveLabel))}日`, colX[3], y, cols[3].w, rowH, fs, C.ink, 'center');
    // 理由（行の中で上下中央）
    const ls = lines[i];
    ls.forEach((ln, k) => {
      p.txt(ln, colX[REASON] + REASON_PAD, y + rowH / 2 + (k - (ls.length - 1) / 2) * lineH + fs * 0.36, fs, C.ink);
    });
    y += rowH;
  });

  // 合計（日程のすぐ下）
  const ty = entries.length === 0 ? bodyTop + baseH : y;
  p.rect(M.l, ty, RIGHT - M.l, totalH, { fill: C.primarySoft });
  p.hline(M.l, RIGHT, ty, C.primary, 0.9);
  p.cell('合計', colX[1], ty, cols[1].w, totalH, 8.5, C.primary, 'left', 8);
  p.cell(`${entries.length}件`, colX[2], ty, cols[2].w, totalH, 8, C.sub, 'center');
  p.cell(`${days(leaveDays)}日`, colX[3], ty, cols[3].w, totalH, 9.5, C.primary, 'center');

  writeSignAreas(doc, p.signAreas);
  return doc.save();
}

export async function buildLateEarlyApplicationPdf(
  fontBytes: ArrayBuffer | Uint8Array,
  data: LateEarlyApplicationData,
  seal = '',
  approverSeal = '',
  confirmerSeal = '',
): Promise<Uint8Array> {
  const { applicationDate, name, type, targetDate, scheduledTime, actualTime, reason } = data;
  const { doc, p, signs } = await createDoc(
    fontBytes, `遅刻・早退申請書 ${jpDate(applicationDate)} ${name}`, seal, approverSeal, confirmerSeal,
  );
  drawHeader(p, '遅刻・早退申請書', name, applicationDate, signs);

  // 遅れた・早く帰った時間（時刻が逆・未入力なら出さない）
  const s = minutesOf(scheduledTime), a = minutesOf(actualTime);
  const diff = s === null || a === null ? 0 : type === '遅刻' ? a - s : s - a;
  const time = (t: string) => (t ? shortTime(t) : '—');
  const target = targetDate ? `${jpDate(targetDate)}（${DOW_JA[dowOf(targetDate)]}）` : '—';

  drawSummary(p, [
    { label: '種別', value: type, unit: '', w: 72 },
    { label: '対象日', value: target, unit: '', w: 150 },
    { label: '本来の時刻', value: time(scheduledTime), unit: '', w: 82, zero: !scheduledTime },
    { label: '実際の時刻', value: time(actualTime), unit: '', w: 82, zero: !actualTime },
  ], { label: `${type}時間`, value: diff > 0 ? hm(diff) : '—', unit: '' });

  drawTextBox(p, '理由', reason, SUM_Y + SUM_H + 16);

  writeSignAreas(doc, p.signAreas);
  return doc.save();
}

// 申請日の yymmdd と社員番号・苗字でファイル名をつける（例: 03_休暇申請書261102_1234山田.pdf）
function fileName(prefix: string, applicationDate: string, employeeId: string, lastName: string): string {
  const yymmdd = applicationDate.replace(/-/g, '').slice(2);
  const userPart = (employeeId || lastName) ? `_${employeeId}${lastName}` : '';
  return `${prefix}${yymmdd}${userPart}.pdf`;
}

// seals: 本人・承認・確認の欄に押す印鑑の文字（承認・確認は、承認済み・確認済みのときだけ）
export async function printLeaveApplication(
  data: LeaveApplicationData, employeeId = '', lastName = '', seals: SealTexts = {},
): Promise<void> {
  const seal = await sealImage(seals.self ?? '');
  const approverSeal = await sealImage(seals.approver ?? '');
  const confirmerSeal = await sealImage(seals.confirmer ?? '');
  const bytes = await withPdfFont((fontBytes) => buildLeaveApplicationPdf(fontBytes, data, seal, approverSeal, confirmerSeal));
  downloadPdf(bytes, fileName('03_休暇申請書', data.applicationDate, employeeId, lastName));
}

export async function printLateEarlyApplication(
  data: LateEarlyApplicationData, employeeId = '', lastName = '', seals: SealTexts = {},
): Promise<void> {
  const seal = await sealImage(seals.self ?? '');
  const approverSeal = await sealImage(seals.approver ?? '');
  const confirmerSeal = await sealImage(seals.confirmer ?? '');
  const bytes = await withPdfFont((fontBytes) => buildLateEarlyApplicationPdf(fontBytes, data, seal, approverSeal, confirmerSeal));
  downloadPdf(bytes, fileName('04_遅早退申請書', data.applicationDate, employeeId, lastName));
}
