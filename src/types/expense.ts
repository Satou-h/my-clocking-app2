// 経費精算書（申請ごとに1枚。申請日の月の書類として提出する）

// 1枚に載せられる明細の数（会社の様式と同じ6行）
export const EXPENSE_MAX_ITEMS = 6;
// 1枚に付けられる領収書の写真の数
export const EXPENSE_MAX_RECEIPTS = 10;

export interface ExpenseItem {
  id: string;
  date: string; // 購入日（YYYY-MM-DD）
  item: string; // 品名
  payee: string; // 支払先
  amount: number; // 金額（円）
  reason: string; // 事由
}

export interface ExpenseApplicationRecord {
  id: string;
  applicationDate: string;
  // 保存したときの氏名（PDF にはユーザー管理で設定した氏名を印字する）
  name: string;
  items: ExpenseItem[];
  notes: string; // 備考
  // 領収書の写真（Storage の expense-receipts バケットのパス。「持ち主の user_id/申請書の id/ファイル名.jpg」）
  receipts: string[];
}

export function expenseTotal(items: Pick<ExpenseItem, 'amount'>[]): number {
  return items.reduce((sum, i) => sum + (Number(i.amount) || 0), 0);
}
