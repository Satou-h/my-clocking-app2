/**
 * receipts.ts — 経費精算書に付ける領収書の写真（Supabase Storage の expense-receipts バケット）
 *
 * ・写真は端末で縮小して JPEG にしてから送る（長い辺 1600px。バケットは JPEG・5MB まで）
 * ・置き場所は「データの持ち主の user_id/申請書の id/ランダムな名前.jpg」。申請書の行（receipts 列）にこのパスを持つ
 * ・読めるのは本人・上長・管理者。置く・消すことができるのは本人とリーダー・管理者で、申請書が締められていないとき
 *   （データベースの Storage のポリシーで制限する）
 * ・写真は選んだときにすぐ送る。申請書を保存せずにやめたときと、保存して外した写真・削除した申請書の写真は消す
 */
import { supabase } from './supabase';
import { dataOwnerId } from './cloudSync';
import { generateId } from './storage';

export const RECEIPT_BUCKET = 'expense-receipts';
const MAX_SIDE = 1600;
const QUALITY = 0.82;
const MAX_BYTES = 5 * 1024 * 1024;

function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした（写真の形式に対応していない可能性があります）')); };
    img.src = url;
  });
}

// 写真を縮小して JPEG にする（向きはブラウザが EXIF に合わせて描く）
export async function compressReceipt(file: Blob): Promise<Blob> {
  const img = await loadImage(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('画像を変換できませんでした');
  ctx.fillStyle = '#fff'; // 透過部分は白にする
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
  if (!blob) throw new Error('画像を変換できませんでした');
  if (blob.size > MAX_BYTES) throw new Error('画像が大きすぎます');
  return blob;
}

function storageErrorText(e: { message: string; statusCode?: string | number }): string {
  const msg = e.message ?? '';
  if (/bucket not found/i.test(msg)) return '領収書の写真の保存先がデータベースにまだ用意されていません。管理者に連絡してください';
  if (/row-level security|unauthorized|403/i.test(msg) || String(e.statusCode) === '403') {
    return '提出済みの書類か、変更する権限のないデータのため保存できません';
  }
  if (/fetch|network|load failed/i.test(msg)) return 'クラウドに接続できません。通信状態を確認してください';
  return msg;
}

// 写真を縮小して送り、置いたパスを返す
export async function uploadReceipt(applicationId: string, file: Blob): Promise<string> {
  const owner = dataOwnerId();
  if (!owner) throw new Error('ログインしてください');
  const body = await compressReceipt(file);
  const path = `${owner}/${applicationId}/${generateId()}.jpg`;
  const { error } = await supabase.storage.from(RECEIPT_BUCKET).upload(path, body, {
    contentType: 'image/jpeg', upsert: false,
  });
  if (error) throw new Error(storageErrorText(error));
  return path;
}

// 写真を消す（消せなかったときは理由を返す。消せなくても申請書の保存は止めない）
export async function removeReceipts(paths: string[]): Promise<string | null> {
  if (paths.length === 0) return null;
  const { error } = await supabase.storage.from(RECEIPT_BUCKET).remove(paths);
  return error ? storageErrorText(error) : null;
}

// 写真のデータ（PDF に貼る・画面に出す）。読めなければ null
export async function downloadReceipt(path: string): Promise<Blob | null> {
  const { data, error } = await supabase.storage.from(RECEIPT_BUCKET).download(path);
  return error || !data ? null : data;
}

// 画面に出すための一時的な URL（1時間有効）。読めなければ null
export async function receiptUrls(paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (paths.length === 0) return out;
  const { data } = await supabase.storage.from(RECEIPT_BUCKET).createSignedUrls(paths, 3600);
  for (const d of data ?? []) if (d.path && d.signedUrl && !d.error) out.set(d.path, d.signedUrl);
  return out;
}
