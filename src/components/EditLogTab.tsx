import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../utils/supabase';
import {
  ACTION_LABELS, DOC_STATUS_LABELS, describeEditLog, fetchEditLogs, type EditLog, type EditLogFilter,
} from '../utils/editLogs';
import { memberName, refreshReviewMembers, useReviewMembers } from '../utils/review';
import { useCloudState } from '../utils/cloudSync';

interface Props {
  isReviewer: boolean;
}

// 書類の月の選択肢（3か月先から2年前まで）
function monthOptions(): { value: string; label: string }[] {
  const now = new Date();
  const out: { value: string; label: string }[] = [];
  for (let i = 3; i >= -24; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    const y = d.getFullYear();
    const m = d.getMonth() + 1;
    out.push({ value: `${y}-${String(m).padStart(2, '0')}`, label: `${y}年${m}月` });
  }
  return out;
}

function fmtDateTime(iso: string, withYear: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${withYear ? `${d.getFullYear()}年` : ''}${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

// 修正した日時（続けて直した分は「14:05〜14:12」のように最初と最後を出す）
function fmtWhen(log: EditLog): string {
  const thisYear = new Date().getFullYear();
  const start = new Date(log.createdAt);
  const end = new Date(log.updatedAt);
  const withYear = end.getFullYear() !== thisYear;
  const last = fmtDateTime(log.updatedAt, withYear);
  if (Number.isNaN(start.getTime()) || end.getTime() - start.getTime() < 60_000) return last;
  if (start.toDateString() === end.toDateString()) {
    return `${fmtDateTime(log.createdAt, withYear)}〜${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;
  }
  return `${fmtDateTime(log.createdAt, withYear)}〜${last}`;
}

// 修正の記録（リーダー・管理者がメンバーのデータを修正した記録）
// ・本人: 自分のデータへの修正
// ・リーダー・管理者: 全員分（人で絞り込める）。メンバーのデータを開いている間は、その人の分だけ
export default function EditLogTab({ isReviewer }: Props) {
  const viewing = useCloudState().viewing;
  const review = useReviewMembers();
  const [me, setMe] = useState<string | null>(null);
  const [person, setPerson] = useState(''); // '' = 全員
  const [month, setMonth] = useState(''); // '' = すべての月
  const [items, setItems] = useState<EditLog[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const months = monthOptions();

  useEffect(() => {
    let alive = true;
    void supabase.auth.getSession().then(({ data }) => { if (alive) setMe(data.session?.user.id ?? null); });
    return () => { alive = false; };
  }, []);

  // リーダー・管理者は、人の名前を出すためにメンバーの一覧を使う（「メンバーの提出」と同じ一覧）
  useEffect(() => {
    if (isReviewer) void refreshReviewMembers({ maxAge: 60_000 });
  }, [isReviewer]);

  // メンバーのデータを開いている間は、その人の分だけ。本人は自分の分だけ（データベースでも自分の分しか読めない）
  const userId = viewing ? viewing.userId : isReviewer ? person || undefined : undefined;
  const monthFilter = month || undefined;

  // offset 件目から読み込む（0 なら最初から読み直す）。後から始めた読み込みの結果だけを使う
  const load = useCallback((offset: number) => {
    const id = ++seq.current;
    const filter: EditLogFilter = { userId, month: monthFilter };
    fetchEditLogs(filter, offset).then(
      (r) => {
        if (id !== seq.current) return;
        setItems((prev) => {
          if (offset === 0 || !prev) return r.items;
          // 読み込んでいる間に新しい修正があると、同じ記録が続きにも入ることがある
          const seen = new Set(prev.map((l) => l.id));
          return [...prev, ...r.items.filter((l) => !seen.has(l.id))];
        });
        setHasMore(r.hasMore);
        setError('');
        setLoading(false);
      },
      (e) => {
        if (id !== seq.current) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      },
    );
  }, [userId, monthFilter]);

  // 開いたときと、絞り込みを変えたときに読み込む
  useEffect(() => { load(0); }, [load]);

  function reload(offset: number) {
    setLoading(true);
    load(offset);
  }
  function changeFilter(apply: () => void) {
    apply();
    setItems(null);
    setHasMore(false);
    setError('');
    setLoading(true);
  }

  const nameById = new Map((review.members ?? []).map((m) => [m.userId, memberName(m)]));
  const personName = (id: string) => (id === me ? 'あなた' : nameById.get(id) ?? '（名前を読み込めない人）');
  // 誰のデータかを出すのは、リーダー・管理者が全員分を見ているときだけ
  const showTarget = isReviewer && !viewing && !person;

  return (
    <div className="bulk-tab edit-log-tab">
      <h2>修正の記録</h2>
      <p className="hint">
        {viewing
          ? <><strong>{viewing.name}さん</strong>のデータを、リーダー・管理者が修正した記録です（本人も見られます）。</>
          : isReviewer
            ? 'リーダー・管理者がメンバーのデータを修正した記録です（あなたのデータへの修正も含みます）。本人も、自分のデータへの修正の記録を見られます。'
            : 'リーダー・管理者があなたのデータを修正した記録です。'}
        提出の前後にかかわらず、勤怠・交通費・申請書類・作業報告書・スキル表を追加・変更・削除すると残ります。
        続けて直した分は1件にまとめ、変更前と変更後の内容を出します。記録は消せません。
      </p>

      <div className="list-filter edit-log-filter">
        {isReviewer && !viewing && (
          <select value={person} onChange={(e) => { const v = e.target.value; changeFilter(() => setPerson(v)); }} aria-label="誰のデータか">
            <option value="">全員</option>
            {me && <option value={me}>自分</option>}
            {(review.members ?? []).filter((m) => !m.submissionExempt)
              .map((m) => <option key={m.userId} value={m.userId}>{memberName(m)}</option>)}
            {review.members?.some((m) => m.submissionExempt) && (
              <optgroup label="提出不要の人">
                {review.members.filter((m) => m.submissionExempt)
                  .map((m) => <option key={m.userId} value={m.userId}>{memberName(m)}</option>)}
              </optgroup>
            )}
          </select>
        )}
        <select value={month} onChange={(e) => { const v = e.target.value; changeFilter(() => setMonth(v)); }} aria-label="書類の月">
          <option value="">すべての月</option>
          {months.map((m) => <option key={m.value} value={m.value}>{m.label}の書類</option>)}
        </select>
        <button
          type="button"
          className="btn btn-secondary btn-sm edit-log-reload"
          disabled={loading}
          onClick={() => reload(0)}
        >
          {loading && items ? '読み込んでいます…' : '読み込み直す'}
        </button>
      </div>

      {error && <div className="notice-banner" role="status"><span>修正の記録を読み込めませんでした（{error}）</span></div>}
      {!error && items === null && <p className="hint">読み込んでいます…</p>}
      {items !== null && items.length === 0 && !error && (
        <p className="hint edit-log-empty">
          {month ? 'この月の書類への修正の記録はありません。' : '修正の記録はありません。'}
        </p>
      )}

      {items !== null && items.length > 0 && (
        <ol className="edit-log-list">
          {items.map((log) => {
            const v = describeEditLog(log);
            return (
              <li key={log.id} className="edit-log-item">
                <div className="edit-log-head">
                  <time className="edit-log-time" dateTime={log.updatedAt}>{fmtWhen(log)}</time>
                  <span className="edit-log-editor">
                    {log.editorName ? `${log.editorName}さん` : '（名前未設定のリーダー・管理者）'}が修正
                  </span>
                  {showTarget && <span className="edit-log-target">{personName(log.userId)}のデータ</span>}
                </div>
                <div className="edit-log-subject">
                  <span className={`edit-log-action edit-log-action-${log.action}`}>{ACTION_LABELS[log.action]}</span>
                  <strong>{v.docLabel}</strong>
                  {v.subject && <span>{v.subject}</span>}
                  {log.table !== 'skill_sheets' && (
                    <span className={`edit-log-status edit-log-status-${log.docStatus || 'none'}`}>
                      修正時: {DOC_STATUS_LABELS[log.docStatus]}
                    </span>
                  )}
                </div>
                <ul className="edit-log-changes">
                  {v.changes.map((c, i) => (
                    <li key={i}>
                      <span className="edit-log-label">{c.label}</span>
                      {(c.before !== undefined || c.after !== undefined) && (
                        <span className="edit-log-values">
                          {c.before !== undefined && <span className="edit-log-before">{c.before}</span>}
                          {c.before !== undefined && c.after !== undefined && <span className="edit-log-arrow" aria-label="から">→</span>}
                          {c.after !== undefined && <span className="edit-log-after">{c.after}</span>}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ol>
      )}

      {hasMore && items !== null && (
        <button type="button" className="btn btn-secondary edit-log-more" disabled={loading} onClick={() => reload(items.length)}>
          {loading ? '読み込んでいます…' : 'さらに前の記録を見る'}
        </button>
      )}
    </div>
  );
}
