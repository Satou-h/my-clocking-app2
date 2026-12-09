/**
 * MembersBulkDownload.tsx — 管理者が複数人の書類をまとめてダウンロードする（ダウンロード画面の「メンバーの書類」）
 *
 * ・人と書類を選ぶと、1人ずつデータベースから読み込んでPDFを作り、人ごとのフォルダに分けた1つのZIPで保存する
 *   （PDFの中身は本人がダウンロードするものと同じ。確認済み・承認済みの書類には確認・承認した人の印鑑が押される）
 * ・その月に対象のない書類（休暇・遅刻早退がない月の申請書など）は作らない
 * ・未入力・不備がある書類は作らず、結果に人ごとに出す。「提出済みの書類だけ」を選ぶと、未提出・差し戻しの書類も作らない
 * ・本人が入れる検算（現場の総勤務時間）は見ない
 * ・作っている間は画面の操作をふさぐ（メモリ上のデータを一時的にその人のものに入れ替えるため。cloudSync の readMembersData）
 */
import { useEffect, useState } from 'react';
import { DOC_KEYS, DOC_LABELS, type DocKey } from '../types/document';
import { listMembers, type Member } from '../utils/members';
import { readMembersData } from '../utils/cloudSync';
import {
  loadPaidLeaveSettings, loadRecords, loadTransportRecords, loadUserProfile, loadWorkSettings,
} from '../utils/storage';
import { buildMonthDocs } from '../utils/monthDocs';
import { makeMonthPdfs } from '../utils/monthPdfs';
import { getSubmissionState, findSubmission, isLockedStatus } from '../utils/submissions';
import { makeZip, type ZipEntry } from '../utils/zip';
import { deliverPdfs } from '../utils/pdfOutput';

interface Props {
  year: number;
  month: number;
}

interface MemberOutcome {
  files: File[];
  skipped: { doc: DocKey; reason: string }[];
}

interface ResultRow {
  name: string;
  fileCount: number;
  skipped: { doc: DocKey; reason: string }[];
  error: string | null;
}

const memberName = (m: Member) => m.fullName || m.lastName || m.email;

// ZIPの中のフォルダ名に使えない文字を除く
function folderName(m: Member): string {
  const raw = [m.employeeId, memberName(m)].filter(Boolean).join('_');
  return raw.replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, '') || m.userId;
}

export default function MembersBulkDownload({ year, month }: Props) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedMembers, setSelectedMembers] = useState<Set<string>>(new Set());
  const [docs, setDocs] = useState<Set<DocKey>>(() => new Set(DOC_KEYS));
  const [onlySubmitted, setOnlySubmitted] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  // 結果は、作ったときの年月・条件のまま見ているときだけ出す
  const [results, setResults] = useState<{ key: string; rows: ResultRow[] } | null>(null);
  const resultKey = `${year}-${month}-${onlySubmitted}`;
  const shownResults = results?.key === resultKey ? results.rows : null;

  useEffect(() => {
    let alive = true;
    listMembers()
      .then((list) => {
        if (!alive) return;
        // 提出不要の人は後ろに並べ、初めは選ばない
        const sorted = [...list].sort((a, b) => Number(a.submissionExempt) - Number(b.submissionExempt)
          || (a.employeeId || '￿').localeCompare(b.employeeId || '￿', 'ja'));
        setMembers(sorted);
        setSelectedMembers(new Set(sorted.filter((m) => !m.submissionExempt).map((m) => m.userId)));
      })
      .catch((e: Error) => { if (alive) setLoadError(e.message); });
    return () => { alive = false; };
  }, []);

  const running = progress !== null;
  const allMembers = !!members && members.length > 0 && members.every((m) => selectedMembers.has(m.userId));
  const allDocs = DOC_KEYS.every((k) => docs.has(k));
  const blockReason = !members ? '' : selectedMembers.size === 0 ? '人を選んでください'
    : docs.size === 0 ? '出力する書類を選んでください' : '';

  function toggleMember(id: string) {
    setSelectedMembers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function toggleDoc(key: DocKey) {
    setDocs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  // メモリ上のデータがその人のものに入れ替わっている間に呼ばれる
  async function readOne(): Promise<MemberOutcome> {
    const p = loadUserProfile();
    if (!p.employeeId || !p.lastName) throw new Error('社員番号・苗字が「ユーザー管理」で設定されていません');
    const source = {
      records: loadRecords(), transportRecords: loadTransportRecords(),
      workSettings: loadWorkSettings(), paidLeaveSettings: loadPaidLeaveSettings(),
    };
    const { items } = buildMonthDocs(
      year, month, source.records, source.transportRecords, source.workSettings, source.paidLeaveSettings,
    );
    const subs = getSubmissionState().items;
    const targets: DocKey[] = [];
    const skipped: MemberOutcome['skipped'] = [];
    for (const { key, doc } of items) {
      if (!docs.has(key) || !doc.required) continue;
      if (onlySubmitted && !isLockedStatus(findSubmission(subs, key, year, month)?.status)) {
        skipped.push({ doc: key, reason: '未提出' });
      } else if (!doc.complete) {
        skipped.push({ doc: key, reason: '未入力・不備あり' });
      } else {
        targets.push(key);
      }
    }
    const files = targets.length > 0 ? await makeMonthPdfs(year, month, targets, source) : [];
    return { files, skipped };
  }

  async function handleDownload() {
    if (!members || blockReason) return;
    const targets = members.filter((m) => selectedMembers.has(m.userId));
    setResults(null);
    setProgress({ done: 0, total: targets.length });
    try {
      const out = await readMembersData(
        targets.map((m) => m.userId),
        () => readOne(),
        (done, total) => setProgress({ done, total }),
      );
      if (typeof out === 'string') { alert(out); return; }

      const byId = new Map(targets.map((m) => [m.userId, m]));
      const entries: ZipEntry[] = [];
      const rows: ResultRow[] = out.map((r) => {
        const m = byId.get(r.userId)!;
        const files = r.value?.files ?? [];
        const folder = folderName(m);
        for (const f of files) entries.push({ name: `${folder}/${f.name}`, file: f });
        return { name: memberName(m), fileCount: files.length, skipped: r.value?.skipped ?? [], error: r.error ?? null };
      });
      setResults({ key: resultKey, rows });

      if (entries.length === 0) { alert('出力できる書類がありませんでした'); return; }
      const zip = await makeZip(entries);
      const peopleCount = rows.filter((r) => r.fileCount > 0).length;
      const zipName = `書類_${year}年${String(month).padStart(2, '0')}月_${peopleCount}名.zip`;
      await deliverPdfs([new File([zip], zipName, { type: 'application/zip' })]);
    } catch (err) {
      alert('PDF生成エラー: ' + (err as Error).message);
    } finally {
      setProgress(null);
    }
  }

  if (loadError) return <p className="cloud-message cloud-message-error">メンバーの一覧を読み込めませんでした: {loadError}</p>;
  if (!members) return <p className="hint">メンバーの一覧を読み込んでいます…</p>;

  return (
    <div className="members-bulk">
      <p className="hint">
        人と書類を選ぶと、{year}年{month}月の書類を1人ずつ作り、人ごとのフォルダに分けた1つのZIPファイルでダウンロードします。
        その月に対象のない書類は作りません。未入力・不備がある書類は作らず、下に人ごとに出します。
      </p>

      <h3 className="members-bulk-heading">人</h3>
      <div className="bulk-select-bar">
        <span className="bulk-select-count">{selectedMembers.size}人を選択中</span>
        <button
          type="button" className="btn btn-secondary btn-sm" disabled={running}
          onClick={() => setSelectedMembers(allMembers ? new Set() : new Set(members.map((m) => m.userId)))}
        >
          {allMembers ? 'すべて解除' : 'すべて選択'}
        </button>
      </div>
      <div className="members-bulk-list">
        {members.map((m) => (
          <label key={m.userId} className="members-bulk-option">
            <input
              type="checkbox" className="bulk-check-select" disabled={running}
              checked={selectedMembers.has(m.userId)} onChange={() => toggleMember(m.userId)}
            />
            <span className="members-bulk-id">{m.employeeId || '－'}</span>
            <span>{memberName(m)}</span>
            {m.submissionExempt && <span className="member-exempt-tag">提出不要</span>}
          </label>
        ))}
      </div>

      <h3 className="members-bulk-heading">書類</h3>
      <div className="bulk-select-bar">
        <span className="bulk-select-count">{docs.size}件を選択中</span>
        <button
          type="button" className="btn btn-secondary btn-sm" disabled={running}
          onClick={() => setDocs(allDocs ? new Set() : new Set(DOC_KEYS))}
        >
          {allDocs ? 'すべて解除' : 'すべて選択'}
        </button>
      </div>
      <div className="members-bulk-list">
        {DOC_KEYS.map((key) => (
          <label key={key} className="members-bulk-option">
            <input
              type="checkbox" className="bulk-check-select" disabled={running}
              checked={docs.has(key)} onChange={() => toggleDoc(key)}
            />
            <span>{DOC_LABELS[key]}</span>
          </label>
        ))}
      </div>

      <label className="members-bulk-option members-bulk-only-submitted">
        <input
          type="checkbox" className="bulk-check-select" disabled={running}
          checked={onlySubmitted} onChange={(e) => setOnlySubmitted(e.target.checked)}
        />
        <span>提出済み・確認済み・承認済みの書類だけ出す（未提出・差し戻しの書類は出さない）</span>
      </label>

      <div className="bulk-download-actions">
        <button className="btn btn-primary" disabled={!!blockReason || running} onClick={handleDownload}>
          {running ? '作成中…' : `${selectedMembers.size}人分の書類をダウンロード`}
        </button>
        {blockReason && <span className="bulk-download-hint">{blockReason}</span>}
      </div>

      {shownResults && (
        <div className="members-bulk-results">
          <h3 className="members-bulk-heading">結果</h3>
          <ul>
            {shownResults.map((r, i) => (
              <li key={i} className={r.error ? 'members-bulk-error' : undefined}>
                <strong>{r.name}</strong>：
                {r.error ? `作れませんでした（${r.error}）` : `${r.fileCount}件`}
                {r.skipped.length > 0 && (
                  <span className="members-bulk-skipped">
                    {' '}／ 出していない書類: {r.skipped.map((s) => `${DOC_LABELS[s.doc]}（${s.reason}）`).join('、')}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 作っている間はメモリ上のデータがほかの人のものになるため、画面の操作をふさぐ */}
      {progress && (
        <div className="share-prompt-backdrop" role="alert" aria-busy="true">
          <div className="share-prompt">
            <p className="share-prompt-title">書類を作成しています（{Math.min(progress.done + 1, progress.total)}／{progress.total}人）</p>
            <p className="share-prompt-hint">終わるまでこの画面のままお待ちください。</p>
          </div>
        </div>
      )}
    </div>
  );
}
