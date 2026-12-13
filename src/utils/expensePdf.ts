// 経費精算書PDF（pdf-lib・A4縦）。会社の様式と同じ項目（申請日・氏名・購入日・品名・支払先・金額・事由・合計金額・
// 領収書添付欄・備考・注意書き）を、交通費精算書・申請書と同じデザインで並べる
// ・押印欄は交通費精算書と同じ「承認・検印・領収印・本人印」（承認済み・確認済みなら承認・検印に押す）
// ・領収書の写真は添付欄に並べる（4枚まで）。それより多いときは、続きのページに6枚ずつ並べる
import { PDFDocument, type PDFImage, type PDFPage } from 'pdf-lib';
import type { ExpenseItem } from '../types/expense';
import { EXPENSE_MAX_ITEMS, expenseTotal } from '../types/expense';
import { getHolidayName } from './holidays';
import { sealImage, type SealTexts } from './seal';
import { downloadReceipt } from './receipts';
import {
  C, DOW_JA, createPainter, downloadPdf, drawImageFit, drawParagraph, embedAppFont, markLeaderSigned,
  withPdfFont, writeSignAreas, type Painter,
} from './pdfKit';

export interface ExpensePdfData {
  applicationDate: string;
  name: string;
  items: ExpenseItem[];
  notes: string;
}

const W = 595.28, H = 841.89; // A4 縦
const M = { l: 36, r: 36, t: 30, b: 30 };
const RIGHT = W - M.r;
const FIRST_PAGE_RECEIPTS = 4;
const NEXT_PAGE_RECEIPTS = 6;

const yen = (n: number) => `¥${n.toLocaleString('ja-JP')}`;
// "2026-10-23" → "2026年10月23日"
const jpDate = (d: string) => d.replace(/^(\d{4})-0?(\d+)-0?(\d+)$/, '$1年$2月$3日');
// "2026-10-23" → "10/23"
const md = (d: string) => d.replace(/^\d{4}-0?(\d+)-0?(\d+)$/, '$1/$2');

function drawHeader(p: Painter, title: string, name: string, applicationDate: string, signs: Record<string, PDFImage | undefined>) {
  p.txt(title, M.l, M.t + 26, 18, C.primary);
  let x = M.l;
  const metaY = M.t + 50;
  const meta = (label: string, value: string, size: number) => {
    p.txt(label, x, metaY, 7, C.sub); x += p.width(label, 7) + 5;
    p.txt(value, x, metaY, size, C.ink); x += p.width(value, size) + 18;
  };
  meta('申請日', applicationDate ? jpDate(applicationDate) : '—', 9);
  meta('氏名', name || '　'.repeat(7), 11); // 未入力なら手書きできるよう空けておく
  const stampX = p.stamps(['承認', '検印', '領収印', '本人印'], RIGHT, M.t, 46, 54, signs);
  p.hline(M.l, stampX - 14, M.t + 58, C.primary, 1.2);
}

// 領収書の写真を、枠 (x, y, w, h) の中に cols × rows で並べる（no は通し番号の始まり）
function drawReceiptGrid(
  page: PDFPage, p: Painter, images: (PDFImage | null)[], x: number, y: number, w: number, h: number,
  cols: number, rows: number, firstNo: number,
) {
  const gap = 8;
  const cw = (w - gap * (cols - 1)) / cols;
  const ch = (h - gap * (rows - 1)) / rows;
  images.forEach((img, i) => {
    const cx = x + (cw + gap) * (i % cols);
    const cy = y + (ch + gap) * Math.floor(i / cols);
    p.rect(cx, cy, cw, ch, { stroke: C.line, bw: 0.6 });
    p.txt(`領収書 ${firstNo + i}`, cx + 5, cy + 11, 6.5, C.sub);
    const area = { x: cx + 5, y: H - (cy + ch - 5), w: cw - 10, h: ch - 21 };
    if (img) drawImageFit(page, img, area);
    else p.cell('写真を読み込めませんでした', cx, cy, cw, ch, 8, C.sun, 'center');
  });
}

// 添付欄に並べる枚数に合わせた並べ方（枠に対して写真が大きく見えるもの）
function gridOf(n: number): { cols: number; rows: number } {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n === 2) return { cols: 2, rows: 1 };
  if (n === 3) return { cols: 3, rows: 1 };
  return { cols: 2, rows: 2 };
}

export async function buildExpensePdf(
  fontBytes: ArrayBuffer | Uint8Array,
  data: ExpensePdfData,
  receipts: (Uint8Array | null)[], // 領収書の写真（JPEG）。読めなかった写真は null
  seal = '', // 本人印欄に押す印鑑（PNG の data URL）
  approverSeal = '', // 承認済みなら、承認欄に押す承認した人の印鑑
  confirmerSeal = '', // 確認済み・承認済みなら、検印欄に押す確認した人の印鑑
): Promise<Uint8Array> {
  const { applicationDate, name, notes } = data;
  const items = data.items.slice(0, EXPENSE_MAX_ITEMS);
  const doc = await PDFDocument.create();
  const font = await embedAppFont(doc, fontBytes);
  doc.setTitle(`経費精算書 ${applicationDate ? jpDate(applicationDate) : ''} ${name}`.trim());

  const page = doc.addPage([W, H]);
  const p = createPainter(page, font);
  const signs = {
    本人印: seal ? await doc.embedPng(seal) : undefined,
    承認: approverSeal ? await doc.embedPng(approverSeal) : undefined,
    検印: confirmerSeal ? await doc.embedPng(confirmerSeal) : undefined,
  };
  if (signs.検印) markLeaderSigned(doc);
  drawHeader(p, '経費精算書', name, applicationDate, signs);

  const images: (PDFImage | null)[] = [];
  for (const bytes of receipts) {
    try {
      images.push(bytes ? await doc.embedJpg(bytes) : null);
    } catch {
      images.push(null);
    }
  }

  // ── 集計（合計金額をいちばん大きく） ─────────────────────────────────────
  const total = expenseTotal(items);
  const dates = items.map((i) => i.date).filter(Boolean).sort();
  const period = dates.length === 0 ? '—'
    : dates[0] === dates[dates.length - 1] ? md(dates[0]) : `${md(dates[0])} 〜 ${md(dates[dates.length - 1])}`;
  const sumY = M.t + 70, sumH = 46;
  const stats = [
    { label: '購入期間', value: period, unit: '', w: 140 },
    { label: '件数', value: String(items.length), unit: '件', w: 80 },
    { label: '領収書', value: String(receipts.length), unit: '枚', w: 80 },
  ];
  const totalW = RIGHT - M.l - stats.reduce((a, s) => a + s.w, 0);
  p.rect(M.l, sumY, RIGHT - M.l, sumH, { stroke: C.line, bw: 0.7 });
  let sx = M.l;
  stats.forEach((s, i) => {
    if (i > 0) p.vline(sx, sumY + 8, sumY + sumH - 8, C.line, 0.5);
    p.txt(s.label, sx, sumY + 16, 6.8, C.sub, 'center', s.w);
    const zero = s.value === '0';
    const vSize = s.unit ? 13 : 10.5;
    const vw = p.width(s.value, vSize);
    const uw = s.unit ? p.width(s.unit, 7.5) + 1.5 : 0;
    const vx = sx + (s.w - vw - uw) / 2;
    p.txt(s.value, vx, sumY + 35, vSize, zero ? C.faint : C.ink);
    if (s.unit) p.txt(s.unit, vx + vw + 1.5, sumY + 35, 7.5, zero ? C.faint : C.sub);
    sx += s.w;
  });
  p.rect(sx, sumY, totalW, sumH, { fill: C.primarySoft });
  p.txt('合計金額', sx, sumY + 16, 6.8, C.primary, 'center', totalW);
  p.txt(yen(total), sx, sumY + 37, 17, C.primary, 'center', totalW);

  // ── 明細（様式どおり6行。空いた行は手書きできるよう枠だけ出す） ─────────────
  const cols = [
    { key: 'no', label: 'No', w: 24 },
    { key: 'date', label: '購入日', w: 70 },
    { key: 'item', label: '品名', w: 112 },
    { key: 'payee', label: '支払先', w: 104 },
    { key: 'amount', label: '金額', w: 70 },
    { key: 'reason', label: '事由', w: 0 },
  ];
  cols[cols.length - 1].w = RIGHT - M.l - cols.reduce((a, c) => a + c.w, 0);
  const colX: number[] = [];
  cols.reduce((acc, c) => (colX.push(acc), acc + c.w), M.l);
  const ci = (k: string) => cols.findIndex((c) => c.key === k);

  const tY = sumY + sumH + 16, hH = 20, rowH = 22, totalH = 22;
  const bodyTop = tY + hH;
  const fs = 8;
  p.rect(M.l, tY, RIGHT - M.l, hH, { fill: C.primary });
  cols.forEach((c, i) => {
    p.cell(c.label, colX[i], tY, c.w, hH, 7.5, C.white, 'center');
    if (i > 0) p.vline(colX[i], tY + 4, tY + hH - 4, C.white, 0.4, 0.35);
  });
  for (let r = 0; r < EXPENSE_MAX_ITEMS; r++) {
    const y = bodyTop + rowH * r;
    p.hline(M.l, RIGHT, y + rowH, C.line, 0.45);
    for (let c = 1; c < cols.length; c++) p.vline(colX[c], y + 4, y + rowH - 4, C.line, 0.4);
    p.cell(String(r + 1), colX[0], y, cols[0].w, rowH, 6.8, C.faint, 'right', 6);
    const it = items[r];
    if (!it) continue;
    if (it.date) {
      const dow = new Date(it.date + 'T00:00:00').getDay();
      const dayColor = getHolidayName(it.date) || dow === 0 ? C.sun : dow === 6 ? C.sat : C.ink;
      const dc = ci('date');
      p.cell(md(it.date), colX[dc], y, 40, rowH, fs, C.ink, 'right', 0);
      p.cell(DOW_JA[dow], colX[dc] + 44, y, 12, rowH, fs, dayColor, 'left', 0);
    }
    for (const k of ['item', 'payee', 'reason'] as const) {
      const c = ci(k);
      p.cell(p.fit(it[k], fs, cols[c].w - 14), colX[c], y, cols[c].w, rowH, fs, C.ink, 'left', 7);
    }
    p.cell(yen(it.amount), colX[ci('amount')], y, cols[ci('amount')].w, rowH, fs, C.ink);
  }
  const ty = bodyTop + rowH * EXPENSE_MAX_ITEMS;
  p.rect(M.l, ty, RIGHT - M.l, totalH, { fill: C.primarySoft });
  p.hline(M.l, RIGHT, ty, C.primary, 0.9);
  p.cell('合計', colX[1], ty, 60, totalH, 8.5, C.primary, 'left', 8);
  p.cell(`${items.length}件`, colX[ci('item')], ty, 60, totalH, 8, C.sub, 'left', 7);
  p.cell(yen(total), colX[ci('amount')], ty, cols[ci('amount')].w, totalH, 9.5, C.primary);

  // ── 下から: 注意書き・備考 ────────────────────────────────────────────────
  const noteY = H - M.b; // 注意書きのベースライン
  p.txt('【注意】', M.l, noteY, 7.5, C.sub);
  p.txt('使用に際しては、事前に上長の了解を旨とする。', M.l + p.width('【注意】', 7.5) + 6, noteY, 7.5, C.ink);
  const BAND_W = 56;
  const remarksH = 58;
  const remarksY = noteY - 14 - remarksH;
  p.rect(M.l, remarksY, BAND_W, remarksH, { fill: C.primarySoft });
  p.cell('備考', M.l, remarksY, BAND_W, remarksH, 8, C.primary, 'center');
  drawParagraph(p, notes, M.l + BAND_W, remarksY, RIGHT - M.l - BAND_W, remarksH, 8.5, 8);
  p.rect(M.l, remarksY, RIGHT - M.l, remarksH, { stroke: C.lineStrong, bw: 0.7 });

  // ── 領収書添付欄（明細と備考の間） ────────────────────────────────────────
  const boxY = ty + totalH + 14;
  const boxH = remarksY - 12 - boxY;
  const labelH = 16;
  p.rect(M.l, boxY, RIGHT - M.l, boxH, { stroke: C.lineStrong, bw: 0.7 });
  p.rect(M.l, boxY, RIGHT - M.l, labelH, { fill: C.primarySoft });
  const firstImages = images.slice(0, FIRST_PAGE_RECEIPTS);
  const rest = images.slice(FIRST_PAGE_RECEIPTS);
  const restPages = Math.ceil(rest.length / NEXT_PAGE_RECEIPTS);
  p.cell(
    images.length > 0 ? `領収書添付欄（${images.length}枚${restPages > 0 ? `・5枚目からは次のページ` : ''}）` : '領収書添付欄',
    M.l, boxY, RIGHT - M.l, labelH, 7.5, C.primary, 'left', 8,
  );
  if (firstImages.length === 0) {
    p.cell('領収書添付欄', M.l, boxY + labelH, RIGHT - M.l, boxH - labelH, 12, C.faint, 'center');
  } else {
    const { cols: gc, rows: gr } = gridOf(firstImages.length);
    drawReceiptGrid(page, p, firstImages, M.l + 8, boxY + labelH + 8, RIGHT - M.l - 16, boxH - labelH - 16, gc, gr, 1);
  }
  writeSignAreas(doc, p.signAreas);

  // ── 続きのページ（領収書の写真が5枚以上のとき） ───────────────────────────
  for (let i = 0; i < restPages; i++) {
    const pg = doc.addPage([W, H]);
    const pp = createPainter(pg, font);
    pp.txt('経費精算書（領収書の続き）', M.l, M.t + 20, 13, C.primary);
    pp.txt(`申請日 ${applicationDate ? jpDate(applicationDate) : '—'}  氏名 ${name}  ${i + 2}/${restPages + 1}ページ`, M.l, M.t + 38, 8, C.sub);
    pp.hline(M.l, RIGHT, M.t + 46, C.primary, 1);
    const chunk = rest.slice(i * NEXT_PAGE_RECEIPTS, (i + 1) * NEXT_PAGE_RECEIPTS);
    const top = M.t + 58;
    drawReceiptGrid(pg, pp, chunk, M.l, top, RIGHT - M.l, H - M.b - top, 2, 3,
      FIRST_PAGE_RECEIPTS + i * NEXT_PAGE_RECEIPTS + 1);
  }
  return doc.save();
}

// 申請日の yymmdd と社員番号・苗字でファイル名をつける（例: 05_経費精算書261102_1234山田.pdf）
function fileName(applicationDate: string, employeeId: string, lastName: string): string {
  const yymmdd = applicationDate.replace(/-/g, '').slice(2);
  const userPart = (employeeId || lastName) ? `_${employeeId}${lastName}` : '';
  return `05_経費精算書${yymmdd}${userPart}.pdf`;
}

// 領収書の写真をデータベース（Storage）から読み込み、PDFを作って保存する
// 同じ申請日の申請書が複数あるときは、ファイル名が重ならないよう suffix（-2 など）を付ける
export async function printExpenseApplication(
  data: ExpensePdfData, receiptPaths: string[], employeeId = '', lastName = '', seals: SealTexts = {}, suffix = '',
): Promise<void> {
  const receipts = await Promise.all(receiptPaths.map(async (path) => {
    const blob = await downloadReceipt(path);
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  }));
  const seal = await sealImage(seals.self ?? '');
  const approverSeal = await sealImage(seals.approver ?? '');
  const confirmerSeal = await sealImage(seals.confirmer ?? '');
  const bytes = await withPdfFont((fontBytes) => (
    buildExpensePdf(fontBytes, data, receipts, seal, approverSeal, confirmerSeal)
  ));
  downloadPdf(bytes, fileName(data.applicationDate, employeeId, lastName).replace(/\.pdf$/, `${suffix}.pdf`));
}
