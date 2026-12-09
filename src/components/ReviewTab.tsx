import { useEffect, useState } from 'react';
import { DOC_KEYS, DOC_LABELS, type DocKey } from '../types/document';
import { findSubmission } from '../utils/submissions';
import {
  memberName, refreshReviewMembers, useReviewMembers, summarizeMember, otherPendingMonths, OCCASIONAL_DOCS,
  type ReviewMember, type ReviewCellStatus, type MemberMonthSummary,
} from '../utils/review';
import { openMemberData } from '../utils/cloudSync';
import { hasSealText, loadUserProfile } from '../utils/storage';
import Icon from './Icon';

interface Props {
  // メンバーのデータを開いたあと（開いた月の提出画面を出す）
  onOpened: (year: number, month: number) => void;
  // 「印鑑」の画面を開く（自分の印鑑の文字を保存していないとき）
  onOpenSeal: () => void;
}

// 表示する人の絞り込み
type Filter = 'pending' | 'waiting' | 'approved' | 'all';

const FILTERS: { key: Filter; label: string }[] = [
  { key: 'pending', label: '対応待ち' },
  { key: 'waiting', label: '未提出あり' },
  { key: 'approved', label: 'すべて承認済み' },
  { key: 'all', label: '全員' },
];

const EMPTY_MESSAGES: Record<Filter, string> = {
  pending: 'この月に対応待ちの人はいません。',
  waiting: 'この月に未提出・差し戻しの書類がある人はいません。',
  approved: 'この月にすべての書類が承認済みの人はいません。',
  all: '',
};

// 「確認待ち」「承認待ち」はこの画面だけの呼び方（本人の提出画面では「提出済み」「確認済み」）
const CELL_LABELS: Record<ReviewCellStatus, string> = {
  toConfirm: '確認待ち',
  toApprove: '承認待ち',
  rejected: '差し戻し',
  approved: '承認済み',
  missing: '未提出',
  none: '—',
};

function matchesFilter(s: MemberMonthSummary, filter: Filter): boolean {
  switch (filter) {
    case 'pending': return s.pending;
    case 'waiting': return s.waiting;
    case 'approved': return s.allApproved;
    default: return true;
  }
}

// 対応待ちの人のボタンは、中身に合わせた文言と件数にする
function actionLabel(s: MemberMonthSummary): string {
  const c = s.toConfirm.length;
  const a = s.toApprove.length;
  if (c > 0 && a > 0) return `確認・承認する（${c + a}件）`;
  if (c > 0) return `確認する（${c}件）`;
  if (a > 0) return `承認する（${a}件）`;
  return '開く';
}

const docNames = (docs: DocKey[]) => docs.map((d) => DOC_LABELS[d]).join('・');

// 色付きのバッジは、リーダー・管理者が動く必要がある確認待ち・承認待ちだけ。ほかは文字だけで出す
function StatusMark({ status }: { status: ReviewCellStatus }) {
  if (status === 'toConfirm' || status === 'toApprove') {
    return <span className={`review-badge review-badge-${status}`}>{CELL_LABELS[status]}</span>;
  }
  if (status === 'approved') {
    return <span className="review-text review-text-approved"><Icon name="check" size={14} />承認済み</span>;
  }
  if (status === 'none') {
    return <span className="review-text review-text-none" title="提出なし（未提出、またはこの月は不要）">—</span>;
  }
  return <span className={`review-text review-text-${status}`}>{CELL_LABELS[status]}</span>;
}

// スマホのカードでは、書類ごとではなく状態ごとの件数で示す
function SummaryLines({ s }: { s: MemberMonthSummary }) {
  const lines: { status: ReviewCellStatus; docs: DocKey[] }[] = [
    { status: 'toConfirm', docs: s.toConfirm },
    { status: 'toApprove', docs: s.toApprove },
    { status: 'rejected', docs: s.rejected },
    { status: 'missing', docs: s.missing },
  ];
  return (
    <ul className="review-card-lines">
      {lines.filter((l) => l.docs.length > 0).map(({ status, docs }) => (
        <li key={status}>
          {status === 'toConfirm' || status === 'toApprove'
            ? <span className={`review-badge review-badge-${status}`}>{CELL_LABELS[status]} {docs.length}件</span>
            : <span className={`review-text review-text-${status}`}>{CELL_LABELS[status]} {docs.length}件</span>}
          <span className="review-card-docs">{docNames(docs)}</span>
        </li>
      ))}
      {s.allApproved && (
        <li><span className="review-text review-text-approved"><Icon name="check" size={14} />すべて承認済み</span></li>
      )}
    </ul>
  );
}

// リーダー・管理者が、メンバーの提出状況を確かめ、メンバーのデータを開いて書類を確認・承認・修正する画面
// （修正は確認前の書類。まだ提出されていない書類も修正できる）
export default function ReviewTab({ onOpened, onOpenSeal }: Props) {
  // この画面では自分のデータを開いているので、自分の印鑑の文字を保存してあるか分かる
  const sealMissing = !hasSealText(loadUserProfile());
  const now = new Date();
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  // 選んでいなければ（null）、対応待ちの人がいれば「対応待ち」、いなければ「全員」を出す
  const [filter, setFilter] = useState<Filter | null>(null);
  // スマホで「全員」を出しているとき、対応なしの人をたたまずに出すか
  const [showIdle, setShowIdle] = useState(false);
  // 提出不要の人（「ユーザー管理」で設定）も出すか。出さないときも、対応待ちの書類がある人は出す
  const [showExempt, setShowExempt] = useState(false);
  const { members, error, loading } = useReviewMembers();
  const [opening, setOpening] = useState<string | null>(null);

  // 開くたびに読み込み直す（メンバーのデータで確認・承認して戻ってきたときも）
  useEffect(() => { void refreshReviewMembers(); }, []);

  const currentYear = now.getFullYear();
  const years = Array.from({ length: 5 }, (_, i) => currentYear - 2 + i);
  if (!years.includes(year)) years.push(year);
  years.sort((a, b) => a - b);
  const months = Array.from({ length: 12 }, (_, i) => i + 1);

  // 月を切り替えたら、絞り込みはその月の対応待ちの有無で選び直す
  function selectMonth(y: number, m: number) {
    setYear(y);
    setMonth(m);
    setFilter(null);
    setShowIdle(false);
  }

  async function open(m: ReviewMember) {
    setOpening(m.userId);
    const err = await openMemberData({ userId: m.userId, name: memberName(m) });
    setOpening(null);
    if (err) {
      alert(`${memberName(m)}さんのデータを開けませんでした。\n\n${err}`);
      return;
    }
    onOpened(year, month);
  }

  const list = members ?? [];
  const allRows = list.map((m) => ({ m, s: summarizeMember(m, year, month) }));
  const hiddenExempt = allRows.filter((r) => r.m.submissionExempt && !r.s.pending);
  const exemptCount = allRows.filter((r) => r.m.submissionExempt).length;
  const rows = showExempt ? allRows : allRows.filter((r) => !hiddenExempt.includes(r));
  const counts: Record<Filter, number> = {
    pending: rows.filter((r) => r.s.pending).length,
    waiting: rows.filter((r) => r.s.waiting).length,
    approved: rows.filter((r) => r.s.allApproved).length,
    all: rows.length,
  };
  const activeFilter: Filter = filter ?? (counts.pending > 0 ? 'pending' : 'all');
  const visible = rows.filter((r) => matchesFilter(r.s, activeFilter));
  // 対応待ちの人を上にまとめる（それぞれの中は社員番号順のまま）
  const groups = [
    { key: 'pending', label: '対応待ち', rows: visible.filter((r) => r.s.pending) },
    { key: 'idle', label: '対応なし', rows: visible.filter((r) => !r.s.pending) },
  ].filter((g) => g.rows.length > 0);
  // スキルシート・スキル一覧は月ごとの書類ではないため、その月に誰かが提出しているときだけ列を出す
  const docs = DOC_KEYS.filter((doc) => !OCCASIONAL_DOCS.includes(doc)
    || list.some((m) => findSubmission(m.submissions, doc, year, month)));
  const otherMonths = otherPendingMonths(list, year, month);
  // スマホでは、対応待ちの人と一緒に「全員」を出すとき、対応なしの人はたたんでおく
  const idleCollapsible = activeFilter === 'all' && counts.pending > 0;

  function actionButton(m: ReviewMember, s: MemberMonthSummary) {
    return (
      <button
        type="button"
        className={`btn btn-sm review-action ${s.pending ? 'btn-primary' : 'btn-secondary'}`}
        disabled={opening !== null}
        onClick={() => { void open(m); }}
      >
        {opening === m.userId ? '開いています…' : actionLabel(s)}
      </button>
    );
  }

  return (
    <div className="bulk-tab review-tab">
      <h2>メンバーの提出</h2>
      <p className="hint">
        自分以外の全員の提出状況です（「ユーザー管理」で提出不要にした人は、対応待ちの書類がなければ出しません）。色の付いた書類（確認待ち・承認待ち）が、あなたの対応が必要な書類です。
        ボタンを押すとその人のデータを開き、提出画面で書類をPDFで見て確認・承認できます。確認前の書類は、まだ提出されていなくてもいつもの画面で修正できます（修正した内容は「修正の記録」に残り、本人も見られます）。
        確認した書類のPDFには確認の欄（交通費精算書は検印の欄）に、承認した書類のPDFには承認欄に、あなたの印鑑が押されます。
      </p>

      <div className="list-filter">
        <select value={year} onChange={(e) => selectMonth(Number(e.target.value), month)} aria-label="年">
          {years.map((y) => <option key={y} value={y}>{y}年</option>)}
        </select>
        <select value={month} onChange={(e) => selectMonth(year, Number(e.target.value))} aria-label="月">
          {months.map((m) => <option key={m} value={m}>{m}月</option>)}
        </select>
        <button
          type="button"
          className="btn btn-secondary btn-sm review-reload"
          disabled={loading}
          onClick={() => { void refreshReviewMembers(); }}
        >
          {loading && members ? '読み込んでいます…' : '読み込み直す'}
        </button>
      </div>

      {sealMissing && (
        <div className="notice-banner" role="status">
          <span>あなたの印鑑が設定されていないため、確認・承認はできません（データを開いて見ることはできます）。「印鑑」の画面で印鑑の文字を保存してください。</span>
          <button type="button" className="btn-link" onClick={onOpenSeal}>設定する</button>
        </div>
      )}
      {error && (
        <div className="notice-banner" role="status"><span>メンバーの一覧を読み込めませんでした（{error}）</span></div>
      )}
      {otherMonths.length > 0 && (
        <div className="notice-banner review-other-months" role="status">
          <Icon name="alert" />
          <span>ほかの月にも対応待ちがあります</span>
          <span className="review-other-months-links">
            {otherMonths.slice(0, 4).map((o) => (
              <button key={`${o.year}-${o.month}`} type="button" className="btn-link" onClick={() => selectMonth(o.year, o.month)}>
                {o.year}年{o.month}月（{o.count}人）
              </button>
            ))}
          </span>
        </div>
      )}
      {!error && members === null && <p className="hint">読み込んでいます…</p>}
      {members?.length === 0 && (
        <p className="hint">表示できるメンバーがいません。「ユーザー管理」でアカウントを作ると、ここに表示されます。</p>
      )}

      {list.length > 0 && (
        <>
          <div className="review-filters" role="group" aria-label="表示する人の絞り込み">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                className={`review-filter${activeFilter === f.key ? ' is-active' : ''}${f.key === 'pending' && counts.pending > 0 ? ' has-pending' : ''}`}
                aria-pressed={activeFilter === f.key}
                onClick={() => setFilter(f.key)}
              >
                {f.label}<b>{counts[f.key]}人</b>
              </button>
            ))}
          </div>

          <p className="review-legend">
            <span className="review-legend-item"><span className="review-badge review-badge-toConfirm">確認待ち</span>提出済み・確認が必要</span>
            <span className="review-legend-item"><span className="review-badge review-badge-toApprove">承認待ち</span>確認済み・承認が必要</span>
            <span className="review-legend-item"><span className="review-text review-text-none">—</span>提出なし（未提出、またはこの月は不要）</span>
          </p>

          {exemptCount > 0 && (
            <label className="review-show-exempt">
              <input type="checkbox" checked={showExempt} onChange={(e) => setShowExempt(e.target.checked)} />
              提出不要の人も表示する（{exemptCount}人）
            </label>
          )}

          {visible.length === 0 && <p className="hint review-empty">{EMPTY_MESSAGES[activeFilter]}</p>}

          {/* PC: 1行に1人、1列に1書類 */}
          {visible.length > 0 && (
            <div className="review-table-wrap">
              <table className="review-table">
                <thead>
                  <tr>
                    <th scope="col" className="review-col-name">メンバー</th>
                    {docs.map((doc) => <th key={doc} scope="col">{DOC_LABELS[doc]}</th>)}
                    <th scope="col" className="review-col-action">対応</th>
                  </tr>
                </thead>
                {groups.map((g) => (
                  <tbody key={g.key} className={`review-group-${g.key}`}>
                    <tr className="review-group-row">
                      <th scope="rowgroup" colSpan={docs.length + 2}>
                        <span className="review-group-label">{g.label}（{g.rows.length}人）</span>
                      </th>
                    </tr>
                    {g.rows.map(({ m, s }) => (
                      <tr key={m.userId}>
                        <th scope="row" className="review-col-name">
                          <span className="review-name">{memberName(m)}</span>
                          {m.employeeId && <span className="review-id">{m.employeeId}</span>}
                          {m.submissionExempt && <span className="review-exempt">提出不要</span>}
                        </th>
                        {docs.map((doc) => <td key={doc}><StatusMark status={s.cells[doc]} /></td>)}
                        <td className="review-col-action">{actionButton(m, s)}</td>
                      </tr>
                    ))}
                  </tbody>
                ))}
              </table>
            </div>
          )}

          {/* スマホ: 1人1枚のカード */}
          {visible.length > 0 && (
            <div className="review-cards">
              {groups.map((g) => {
                const collapsible = g.key === 'idle' && idleCollapsible;
                return (
                  <section key={g.key} className={`review-card-group review-group-${g.key}`}>
                    {collapsible ? (
                      <button
                        type="button"
                        className="review-card-group-toggle"
                        aria-expanded={showIdle}
                        onClick={() => setShowIdle((v) => !v)}
                      >
                        <span>{g.label}（{g.rows.length}人）</span>
                        <span className="review-card-group-toggle-text">{showIdle ? 'たたむ' : '表示する'}</span>
                      </button>
                    ) : (
                      <h3 className="review-card-group-label">{g.label}（{g.rows.length}人）</h3>
                    )}
                    {(!collapsible || showIdle) && g.rows.map(({ m, s }) => (
                      <div key={m.userId} className="review-card">
                        <div className="review-card-head">
                          <span className="review-name">{memberName(m)}</span>
                          {m.employeeId && <span className="review-id">{m.employeeId}</span>}
                          {m.submissionExempt && <span className="review-exempt">提出不要</span>}
                        </div>
                        <SummaryLines s={s} />
                        {actionButton(m, s)}
                      </div>
                    ))}
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
