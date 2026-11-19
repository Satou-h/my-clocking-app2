// 好きな場所に押す：本人が選んだPDFの、本人が選んだ場所に自分の印鑑（seal.ts の sealImage）を押す
// 場所は画面に表示したページ（PDF.js が描いた向き。ページの回転 /Rotate を反映したもの）の
// 左上を 0、右下を 1 とする割合で受け取り、PDF の座標に直して押す。
// ページが回転していても、画面で見たときに印鑑がまっすぐになるように押す。
// 書類の押印欄に押す処理（stampPdf.ts・各書類のPDF）とは別で、欄の位置は使わない。
import { PDFDocument, degrees, type PDFPage } from 'pdf-lib';

/** 印鑑の大きさ（直径 mm）の選択肢。認印は 9〜12mm、銀行印・実印は 12〜18mm ほど */
export const SEAL_SIZES_MM = [9, 10.5, 12, 13.5, 15, 18];
export const DEFAULT_SEAL_SIZE_MM = 10.5;

/** 1mm あたりのポイント（PDF の長さの単位。1pt = 1/72 インチ） */
export const PT_PER_MM = 72 / 25.4;

/** 押す印鑑1つ。x, y は印鑑の中心（画面で見たページの左上 0・右下 1 の割合）、size は直径（mm） */
export interface SealMark {
  page: number; // 何ページ目か（0 から）
  x: number;
  y: number;
  size: number;
}

// PDFとして読み込む。読み込めないときは、画面に出す理由を投げる
async function loadDoc(src: ArrayBuffer): Promise<PDFDocument> {
  try {
    // 他のアプリで作ったPDFにも押すので、作成ソフトなどの情報は書き換えない
    return await PDFDocument.load(src, { updateMetadata: false });
  } catch (e) {
    // pdf-lib の EncryptedPDFError は instanceof で見分けられないため、メッセージで見分ける
    if (/is encrypted/.test(String((e as Error)?.message))) {
      throw new Error('パスワードや編集の制限がかかったPDFには押せません');
    }
    throw new Error('PDFとして読み込めませんでした');
  }
}

/** 押印できるPDFか確かめる（画面に出す前に、読み込めない・パスワード付きのPDFを止める） */
export async function checkStampable(src: ArrayBuffer): Promise<void> {
  const doc = await loadDoc(src);
  if (doc.getPageCount() === 0) throw new Error('ページがないPDFです');
}

type Box = { x: number; y: number; width: number; height: number };

// 左下が (x, y) になるようにそろえる（PDF の箱は角の順が逆に書かれていることがある）
function normalize(b: Box): Box {
  return {
    x: Math.min(b.x, b.x + b.width),
    y: Math.min(b.y, b.y + b.height),
    width: Math.abs(b.width),
    height: Math.abs(b.height),
  };
}

// 画面に表示される範囲（PDF.js と同じく、CropBox と MediaBox の重なり）
function visibleBox(page: PDFPage): Box {
  const m = normalize(page.getMediaBox());
  const c = normalize(page.getCropBox());
  const x1 = Math.max(m.x, c.x), y1 = Math.max(m.y, c.y);
  const x2 = Math.min(m.x + m.width, c.x + c.width), y2 = Math.min(m.y + m.height, c.y + c.height);
  return x2 > x1 && y2 > y1 ? { x: x1, y: y1, width: x2 - x1, height: y2 - y1 } : m;
}

// ページの回転（0・90・180・270）。PDF.js と同じく 90 の倍数でなければ 0 とみなす
function rotationOf(page: PDFPage): number {
  const r = page.getRotation().angle;
  return r % 90 === 0 ? ((r % 360) + 360) % 360 : 0;
}

// 画面で見たページの割合 (fx, fy) を、PDF の座標に直す。
// /Rotate はページを時計回りに回して表示するので、表示の左上がPDFのどの角にあたるかは回転で変わる
function toPdfPoint(box: Box, rotate: number, fx: number, fy: number): [number, number] {
  const { x, y, width: w, height: h } = box;
  switch (rotate) {
    case 90: return [x + fy * w, y + fx * h];
    case 180: return [x + w - fx * w, y + fy * h];
    case 270: return [x + w - fy * w, y + h - fx * h];
    default: return [x + fx * w, y + h - fy * h];
  }
}

/**
 * src のPDFの marks の場所に印鑑を押したPDFを返す（src は書き換えない）
 * seal: 印鑑の画像（PNG の data URL。seal.ts の sealImage）
 */
export async function stampSealMarks(src: ArrayBuffer, seal: string, marks: SealMark[]): Promise<Uint8Array> {
  const doc = await loadDoc(src);
  const img = await doc.embedPng(seal);
  const pages = doc.getPages();
  for (const m of marks) {
    const page = pages[m.page];
    if (!page) continue;
    const rotate = rotationOf(page);
    const [cx, cy] = toPdfPoint(visibleBox(page), rotate, m.x, m.y);
    const s = m.size * PT_PER_MM;
    // 画面で見てまっすぐになるよう、ページの回転と逆向き（PDF の座標では反時計回りに rotate 度）に回して押す。
    // pdf-lib は画像の左下の角を軸に回すので、回したあとの中心が (cx, cy) にくる位置に左下の角を置く
    const t = (rotate * Math.PI) / 180;
    const cos = Math.round(Math.cos(t)), sin = Math.round(Math.sin(t));
    page.drawImage(img, {
      x: cx - (s / 2) * (cos - sin),
      y: cy - (s / 2) * (sin + cos),
      width: s,
      height: s,
      rotate: degrees(rotate),
    });
  }
  return doc.save();
}

/** 押印したPDFのファイル名（元の名前の後ろに「_押印」を付ける） */
export function stampedFileName(name: string): string {
  const base = name.replace(/\.pdf$/i, '') || '書類';
  return `${base.endsWith('_押印') ? base : `${base}_押印`}.pdf`;
}
