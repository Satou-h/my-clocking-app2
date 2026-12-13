import { useEffect, useRef, useState } from 'react';
import {
  generateId, todayStr, loadExpenseApplications, upsertExpenseApplication, deleteExpenseApplication,
} from '../utils/storage';
import { checkExpenseApplication } from '../utils/completeness';
import { loadName } from '../utils/workReport';
import { removeReceipts, receiptUrls, uploadReceipt } from '../utils/receipts';
import type { ExpenseApplicationRecord } from '../types/expense';
import { EXPENSE_MAX_ITEMS, EXPENSE_MAX_RECEIPTS, expenseTotal } from '../types/expense';
import Icon from './Icon';

interface Props {
  year: number;
  month: number;
  // 保存した申請が一覧に見えるよう、申請日の月を表示する
  onShowMonth: (year: number, month: number) => void;
  // 申請日の年月の選択・提出済みの案内（申請書類の画面と同じもの）
  monthFilter: React.ReactNode;
  monthNotice: React.ReactNode;
}

// 入力中の明細（金額は入力中の文字のまま持つ）
interface ItemDraft {
  id: string;
  date: string;
  item: string;
  payee: string;
  amount: string;
  reason: string;
}

const DOW_LABELS = ['日', '月', '火', '水', '木', '金', '土'];
function fmtDateJp(d: string): string {
  if (!d) return '';
  const dt = new Date(d + 'T00:00:00');
  return `${dt.getMonth() + 1}月${dt.getDate()}日(${DOW_LABELS[dt.getDay()]})`;
}
const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

const emptyItem = (date = ''): ItemDraft => ({ id: generateId(), date, item: '', payee: '', amount: '', reason: '' });
const isBlankItem = (i: ItemDraft) => !i.date && !i.item.trim() && !i.payee.trim() && !i.amount.trim() && !i.reason.trim();
// 全角数字・カンマ・円を取り除いて金額にする（数字でなければ NaN）
const parseAmount = (s: string) => {
  const t = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[,，円¥￥\s]/g, '');
  return /^\d+$/.test(t) ? Number(t) : NaN;
};

function contentOf(applicationDate: string, items: ItemDraft[], notes: string, receipts: string[]): string {
  return JSON.stringify([
    applicationDate,
    items.filter((i) => !isBlankItem(i)).map((i) => [i.date, i.item.trim(), i.payee.trim(), i.amount.trim(), i.reason.trim()]),
    notes.trim(), receipts,
  ]);
}

export default function ExpenseForm({ year, month, onShowMonth, monthFilter, monthNotice }: Props) {
  const [applications, setApplications] = useState<ExpenseApplicationRecord[]>(loadExpenseApplications);
  const [editingId, setEditingId] = useState<string | null>(null);
  // 新しく作る申請書の ID（写真をこの申請書のフォルダに置くため、保存する前から決めておく）
  const [draftId, setDraftId] = useState(generateId);
  const [applicationDate, setApplicationDate] = useState(todayStr);
  const [items, setItems] = useState<ItemDraft[]>(() => [emptyItem()]);
  const [notes, setNotes] = useState('');
  const [receipts, setReceipts] = useState<string[]>([]);
  const [uploading, setUploading] = useState(0);
  const [urls, setUrls] = useState<Map<string, string>>(new Map());
  const fileRef = useRef<HTMLInputElement>(null);

  // この入力の間に送った写真（保存せずにやめたら消す）
  const uploadedRef = useRef<string[]>([]);
  // 画面を閉じたときに、保存していない写真を消すため、いまの申請書の写真を控えておく
  const savedReceiptsRef = useRef<string[]>([]);

  const editing = applications.find((a) => a.id === editingId);
  const currentId = editingId ?? draftId;
  // 写真を送っている間に別の申請書へ切り替えたかを見る
  const currentIdRef = useRef(currentId);
  useEffect(() => { currentIdRef.current = currentId; }, [currentId]);

  useEffect(() => () => {
    // 画面を閉じた: 保存していない写真を消す
    const orphan = uploadedRef.current.filter((p) => !savedReceiptsRef.current.includes(p));
    if (orphan.length > 0) void removeReceipts(orphan);
  }, []);

  // 写真の見本を出すための URL を読み込む（まだ読み込んでいない写真だけ）
  useEffect(() => {
    const missing = receipts.filter((p) => !urls.has(p));
    if (missing.length === 0) return;
    let alive = true;
    void receiptUrls(missing).then((m) => {
      if (!alive || m.size === 0) return;
      setUrls((prev) => new Map([...prev, ...m]));
    });
    return () => { alive = false; };
  }, [receipts, urls]);

  const dirty = editing
    ? contentOf(editing.applicationDate, editing.items.map((i) => ({ ...i, amount: String(i.amount) })), editing.notes, editing.receipts)
      !== contentOf(applicationDate, items, notes, receipts)
    : items.some((i) => !isBlankItem(i)) || notes.trim() !== '' || receipts.length > 0;

  const total = expenseTotal(items.map((i) => ({ amount: parseAmount(i.amount) || 0 })));

  // 保存せずにやめるとき、この入力で送った写真を消す（保存済みの写真は残す）
  function discardUploads() {
    const keep = new Set(editing?.receipts ?? []);
    const orphan = uploadedRef.current.filter((p) => !keep.has(p));
    uploadedRef.current = [];
    if (orphan.length > 0) void removeReceipts(orphan);
  }

  function confirmDiscard(): boolean {
    if (uploading > 0) {
      alert('写真を送っています。終わってからもう一度お試しください。');
      return false;
    }
    return !dirty || window.confirm('入力中の内容が保存されていません。破棄してよろしいですか？');
  }

  function resetForm() {
    setEditingId(null);
    setDraftId(generateId());
    setApplicationDate(todayStr());
    setItems([emptyItem()]);
    setNotes('');
    setReceipts([]);
    savedReceiptsRef.current = [];
  }

  function updateItem(id: string, patch: Partial<ItemDraft>) {
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }

  function addItem() {
    if (items.length >= EXPENSE_MAX_ITEMS) return;
    // 購入日は前の行と同じ日から始める
    setItems((prev) => [...prev, emptyItem(prev[prev.length - 1]?.date ?? '')]);
  }

  function removeItem(id: string) {
    setItems((prev) => (prev.length <= 1 ? [emptyItem()] : prev.filter((i) => i.id !== id)));
  }

  async function handleFiles(files: FileList | null) {
    if (!files || files.length === 0) return;
    const list = [...files];
    const room = EXPENSE_MAX_RECEIPTS - receipts.length;
    if (room <= 0) {
      alert(`領収書の写真は1枚の経費精算書に${EXPENSE_MAX_RECEIPTS}枚までです。`);
      return;
    }
    if (list.length > room) alert(`領収書の写真は${EXPENSE_MAX_RECEIPTS}枚までのため、${room}枚だけ追加します。`);
    const targets = list.slice(0, room);
    const id = currentId;
    setUploading((n) => n + targets.length);
    const errors: string[] = [];
    for (const f of targets) {
      try {
        const path = await uploadReceipt(id, f);
        uploadedRef.current.push(path);
        // 送っている間に別の申請書に切り替えた場合は、その申請書には付けない（保存しない写真として消す）
        setReceipts((prev) => (id === currentIdRef.current ? [...prev, path] : prev));
        setUrls((prev) => new Map(prev).set(path, URL.createObjectURL(f)));
      } catch (e) {
        errors.push(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
    if (errors.length > 0) alert(`写真を追加できませんでした。\n\n${errors.join('\n')}`);
  }
  function removeReceipt(path: string) {
    if (!window.confirm('この写真を外しますか？（保存すると写真も消えます）')) return;
    setReceipts((prev) => prev.filter((p) => p !== path));
  }

  function handleSave() {
    if (uploading > 0) { alert('写真を送っています。終わってから保存してください。'); return; }
    if (!applicationDate) { alert('申請日を入力してください。'); return; }
    const filled = items.filter((i) => !isBlankItem(i));
    if (filled.length === 0) { alert('明細を1行以上入力してください。'); return; }
    const problems: string[] = [];
    filled.forEach((i, n) => {
      const missing = [!i.date && '購入日', !i.item.trim() && '品名', !i.amount.trim() && '金額'].filter(Boolean);
      if (missing.length > 0) problems.push(`${n + 1}行目: ${missing.join('・')}を入力してください`);
      else if (Number.isNaN(parseAmount(i.amount))) problems.push(`${n + 1}行目: 金額は数字で入力してください`);
    });
    if (problems.length > 0) { alert(problems.join('\n')); return; }
    if (receipts.length === 0 && !window.confirm('領収書の写真がありません。このまま保存しますか？（提出するまでに追加してください）')) return;

    const record: ExpenseApplicationRecord = {
      id: currentId,
      applicationDate,
      // 氏名はユーザー管理で設定された氏名（PDF にも出力時の氏名を印字する）
      name: loadName(),
      items: filled.map((i) => ({
        id: i.id, date: i.date, item: i.item.trim(), payee: i.payee.trim(), amount: parseAmount(i.amount), reason: i.reason.trim(),
      })),
      notes: notes.trim(),
      receipts,
    };
    upsertExpenseApplication(record);
    const next = loadExpenseApplications();
    setApplications(next);
    const saved = next.find((a) => a.id === record.id);
    // 提出済みなどで保存が取り消されたときは、写真を消さずに入力を残す
    if (!saved || JSON.stringify(saved.receipts) !== JSON.stringify(record.receipts)) return;

    // 外した写真（保存前に付けていたもの・この入力で送って外したもの）を消す
    const before = new Set([...(editing?.receipts ?? []), ...uploadedRef.current]);
    const removed = [...before].filter((p) => !receipts.includes(p));
    uploadedRef.current = [];
    savedReceiptsRef.current = receipts;
    if (removed.length > 0) {
      void removeReceipts(removed).then((err) => { if (err) console.warn('領収書の写真を消せませんでした', err); });
    }
    const [y, m] = applicationDate.split('-').map(Number);
    if (y !== year || m !== month) onShowMonth(y, m);
    resetForm();
  }

  function handleEdit(a: ExpenseApplicationRecord) {
    if (!confirmDiscard()) return;
    discardUploads();
    setEditingId(a.id);
    setApplicationDate(a.applicationDate);
    setItems(a.items.length > 0 ? a.items.map((i) => ({ ...i, amount: String(i.amount) })) : [emptyItem()]);
    setNotes(a.notes);
    setReceipts(a.receipts);
    savedReceiptsRef.current = a.receipts;
    window.scrollTo(0, 0);
  }

  function handleCancel() {
    if (!confirmDiscard()) return;
    discardUploads();
    resetForm();
  }

  function handleDelete(a: ExpenseApplicationRecord) {
    if (!window.confirm('この経費精算書を削除しますか？（領収書の写真も消えます）')) return;
    deleteExpenseApplication(a.id);
    const next = loadExpenseApplications();
    setApplications(next);
    if (next.some((x) => x.id === a.id)) return; // 提出済みなどで削除が取り消された
    void removeReceipts(a.receipts);
    if (editingId === a.id) {
      uploadedRef.current = [];
      resetForm();
    }
  }

  const monthPrefix = `${year}-${String(month).padStart(2, '0')}`;
  const monthApps = applications
    .filter((a) => a.applicationDate.startsWith(monthPrefix))
    .sort((a, b) => a.applicationDate.localeCompare(b.applicationDate));

  return (
    <>
      <h2 className="section-title">{editingId ? '経費精算書を編集' : '経費精算書'}</h2>
      {monthFilter}
      {monthNotice}

      <div className="leave-app-section">
        <h3 className="leave-app-section-title">申請内容</h3>
        <div className="form-row">
          <label>申請日</label>
          <input type="date" value={applicationDate} onChange={(e) => setApplicationDate(e.target.value)} />
        </div>
        <p className="hint">申請日の月の書類として提出します。1枚に明細は{EXPENSE_MAX_ITEMS}行まで（それより多いときは、もう1枚作ってください）。</p>

        <div className="expense-items">
          {items.map((i, n) => (
            <div key={i.id} className="expense-item">
              <div className="expense-item-head">
                <span className="expense-item-no">{n + 1}</span>
                <button
                  type="button"
                  className="date-tag-remove"
                  onClick={() => removeItem(i.id)}
                  aria-label={`${n + 1}行目を外す`}
                >×</button>
              </div>
              <div className="expense-item-fields">
                <label className="expense-field">
                  <span>購入日</span>
                  <input type="date" value={i.date} onChange={(e) => updateItem(i.id, { date: e.target.value })} />
                </label>
                <label className="expense-field">
                  <span>金額（円）</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={i.amount}
                    onChange={(e) => updateItem(i.id, { amount: e.target.value })}
                    placeholder="1200"
                  />
                </label>
                <label className="expense-field expense-field-wide">
                  <span>品名</span>
                  <input type="text" value={i.item} onChange={(e) => updateItem(i.id, { item: e.target.value })} placeholder="例: USBケーブル" />
                </label>
                <label className="expense-field expense-field-wide">
                  <span>支払先</span>
                  <input type="text" value={i.payee} onChange={(e) => updateItem(i.id, { payee: e.target.value })} placeholder="例: ○○電機 新宿店" />
                </label>
                <label className="expense-field expense-field-full">
                  <span>事由</span>
                  <input type="text" value={i.reason} onChange={(e) => updateItem(i.id, { reason: e.target.value })} placeholder="例: 現場作業用" />
                </label>
              </div>
            </div>
          ))}
          <div className="expense-items-foot">
            <button type="button" className="btn btn-secondary btn-sm" onClick={addItem} disabled={items.length >= EXPENSE_MAX_ITEMS}>
              ＋ 明細を追加{items.length >= EXPENSE_MAX_ITEMS ? `（${EXPENSE_MAX_ITEMS}行まで）` : ''}
            </button>
            <span className="expense-total">合計金額 <strong>{yen(total)}</strong></span>
          </div>
        </div>

        <div className="form-row form-row-top">
          <label>領収書の写真</label>
          <div className="expense-receipts">
            <div className="expense-receipt-list">
              {receipts.map((path, n) => (
                <div key={path} className="expense-receipt">
                  {urls.get(path)
                    ? <a href={urls.get(path)} target="_blank" rel="noreferrer"><img src={urls.get(path)} alt={`領収書 ${n + 1}`} /></a>
                    : <span className="expense-receipt-loading">読み込み中…</span>}
                  <span className="expense-receipt-no">{n + 1}</span>
                  <button type="button" className="expense-receipt-remove" onClick={() => removeReceipt(path)} aria-label={`領収書 ${n + 1}を外す`}>×</button>
                </div>
              ))}
              {uploading > 0 && <div className="expense-receipt expense-receipt-loading">送信中…（{uploading}枚）</div>}
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => { void handleFiles(e.target.files); e.target.value = ''; }}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => fileRef.current?.click()}
              disabled={receipts.length >= EXPENSE_MAX_RECEIPTS}
            >写真を追加（撮影・選択）</button>
            <span className="hint">PDFの領収書添付欄に並べます（4枚まで。5枚目からは次のページ）。{EXPENSE_MAX_RECEIPTS}枚まで付けられます。</span>
          </div>
        </div>

        <div className="form-row form-row-top">
          <label>備考</label>
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} />
        </div>
      </div>

      <div className="leave-app-actions">
        {editingId && <button className="btn btn-secondary" onClick={handleCancel}>新規作成に戻る</button>}
        {!editingId && dirty && <button className="btn btn-secondary" onClick={handleCancel}>入力を消す</button>}
        <button className="btn btn-primary" onClick={handleSave} disabled={uploading > 0}>
          {editingId ? '更新' : '保存'}
        </button>
      </div>

      <div className="leave-app-section">
        <h3 className="leave-app-section-title">保存済みの経費精算書（{year}年{month}月の申請）</h3>
        {monthApps.length === 0 ? (
          <div className="skill-empty">{month}月に申請した経費精算書はありません。</div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>申請日</th>
                  <th>明細</th>
                  <th>合計金額</th>
                  <th>領収書</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {monthApps.map((a) => {
                  const issues = checkExpenseApplication(a);
                  return (
                    <tr key={a.id} className={a.id === editingId ? 'is-editing' : undefined}>
                      <td>{fmtDateJp(a.applicationDate)}</td>
                      <td>
                        {a.items.map((i) => (
                          <div key={i.id}>{fmtDateJp(i.date)} {i.item}{i.payee && `（${i.payee}）`} {yen(i.amount)}</div>
                        ))}
                        {issues.map((t) => <div key={t} className="app-issue"><Icon name="alert" size={13} />{t}</div>)}
                      </td>
                      <td>{yen(expenseTotal(a.items))}</td>
                      <td>{a.receipts.length}枚</td>
                      <td>
                        <div className="actions">
                          <button className="btn-icon btn-edit" onClick={() => handleEdit(a)}>編集</button>
                          <button className="btn-icon btn-delete" onClick={() => handleDelete(a)}>削除</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
