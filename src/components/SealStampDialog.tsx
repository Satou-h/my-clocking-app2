import { useCallback, useEffect, useRef, useState } from 'react';
import { previewRenderWidth, renderPdfPages, type PageImage } from '../utils/pdfRender';
import {
  DEFAULT_SEAL_SIZE_MM, PT_PER_MM, SEAL_SIZES_MM, stampSealMarks, stampedFileName, type SealMark,
} from '../utils/freeStamp';
import { savePdf } from '../utils/pdfOutput';

interface Props {
  // 印鑑を押すPDF（開く前に freeStamp.ts の checkStampable で確かめておく）
  file: File;
  // 押す印鑑の画像（PNG の data URL。seal.ts の sealImage）
  seal: string;
  // 押印したPDFを保存したとき。message は画面に出す結果
  onSaved: (message: string) => void;
  onClose: () => void;
}

interface Mark extends SealMark {
  id: number;
}

// 印鑑をドラッグしている間の情報（押し始めの指の位置・印鑑の位置・ページの大きさ）
interface Drag {
  id: number;
  pointerId: number;
  startX: number;
  startY: number;
  markX: number;
  markY: number;
  width: number;
  height: number;
  moved: boolean;
}

// 拡大の段階（1 = 画面の幅に合わせる）
const ZOOMS = [1, 1.5, 2, 3];

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

// 印鑑を (x, y) を中心に size mm の大きさで置くときの位置と幅（ページに対する割合）
function placeStyle(x: number, y: number, size: number, page: PageImage): React.CSSProperties {
  return { left: `${x * 100}%`, top: `${y * 100}%`, width: `${((size * PT_PER_MM) / page.width) * 100}%` };
}

/**
 * 好きな場所に押す画面。PDFのページを表示し、押したい場所をタップ（クリック）すると印鑑を置く。
 * 置いた印鑑はドラッグ（キーボードなら矢印キー）で動かせ、大きさを変えたり消したりできる。
 * 「保存」で、置いた場所に印鑑を押したPDFを別のファイルとして保存する（元のPDFは変えない）。
 */
export default function SealStampDialog({ file, seal, onSaved, onClose }: Props) {
  const [pages, setPages] = useState<PageImage[]>([]);
  const [rendering, setRendering] = useState(true);
  const [renderError, setRenderError] = useState('');
  const [marks, setMarks] = useState<Mark[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [size, setSize] = useState(DEFAULT_SEAL_SIZE_MM);
  // マウスで押す場所を選んでいる間に、印鑑の見本を薄く出す位置
  const [ghost, setGhost] = useState<{ page: number; x: number; y: number } | null>(null);
  const [zoom, setZoom] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const nextId = useRef(1);
  const drag = useRef<Drag | null>(null);
  // 印鑑を動かし終えた直後の click で、新しい印鑑を置かないようにする（次に押し始めたら解く）
  const suppressClick = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  // 開いている間は後ろの画面をスクロールさせない
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => { document.body.style.overflow = prevOverflow; };
  }, []);

  // ページを画像にして並べる
  useEffect(() => {
    let cancelled = false;
    const urls: string[] = [];
    renderPdfPages(file, previewRenderWidth(), (page) => {
      urls.push(page.url);
      setPages((prev) => [...prev, page]);
    }, () => cancelled)
      .catch((e: Error) => { if (!cancelled) setRenderError(e.message || String(e)); })
      .finally(() => { if (!cancelled) setRendering(false); });
    return () => {
      cancelled = true;
      urls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [file]);

  // 置いた印鑑を保存せずに閉じるときは確かめる
  const requestClose = useCallback(() => {
    if (saving) return;
    if (marks.length > 0 && !window.confirm('押した印鑑はまだ保存されていません。閉じると消えますが、よろしいですか？')) return;
    onClose();
  }, [marks.length, saving, onClose]);

  // Esc で閉じる
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') requestClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestClose]);

  function select(m: Mark) {
    setSelected(m.id);
    setSize(m.size);
  }

  function moveMark(id: number, x: number, y: number) {
    setMarks((list) => list.map((m) => (m.id === id ? { ...m, x: clamp01(x), y: clamp01(y) } : m)));
  }

  function removeMark(id: number) {
    setMarks((list) => list.filter((m) => m.id !== id));
    setSelected((s) => (s === id ? null : s));
    setSaveError('');
  }

  // ページの押した場所に印鑑を置く
  function addMark(e: React.MouseEvent<HTMLDivElement>, page: number) {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    if ((e.target as Element).closest('.seal-stamp-item')) return;
    const r = e.currentTarget.getBoundingClientRect();
    const mark: Mark = {
      id: nextId.current++,
      page,
      x: clamp01((e.clientX - r.left) / r.width),
      y: clamp01((e.clientY - r.top) / r.height),
      size,
    };
    setMarks((list) => [...list, mark]);
    setSelected(mark.id);
    setSaveError('');
  }

  function showGhost(e: React.PointerEvent<HTMLDivElement>, page: number) {
    if (e.pointerType !== 'mouse' || drag.current || (e.target as Element).closest('.seal-stamp-item')) {
      setGhost(null);
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    setGhost({ page, x: clamp01((e.clientX - r.left) / r.width), y: clamp01((e.clientY - r.top) / r.height) });
  }

  function startDrag(e: React.PointerEvent<HTMLDivElement>, m: Mark) {
    if (e.button !== 0) return;
    e.stopPropagation();
    const pageEl = e.currentTarget.closest('.seal-stamp-page');
    if (!pageEl) return;
    const r = pageEl.getBoundingClientRect();
    suppressClick.current = false;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      id: m.id, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
      markX: m.x, markY: m.y, width: r.width, height: r.height, moved: false,
    };
    select(m);
    setGhost(null);
  }

  function moveDrag(e: React.PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX, dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 3) return; // 選ぶだけのタップで印鑑がずれないように
    d.moved = true;
    moveMark(d.id, d.markX + dx / d.width, d.markY + dy / d.height);
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (d.moved) suppressClick.current = true;
    drag.current = null;
  }

  // 矢印キーで 1mm（Shift を押しながらなら 5mm）動かす。Delete・Backspace で消す
  function onMarkKey(e: React.KeyboardEvent<HTMLDivElement>, m: Mark, page: PageImage) {
    const step = (e.shiftKey ? 5 : 1) * PT_PER_MM;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step / page.width, 0],
      ArrowRight: [step / page.width, 0],
      ArrowUp: [0, -step / page.height],
      ArrowDown: [0, step / page.height],
    };
    if (moves[e.key]) {
      e.preventDefault();
      const [dx, dy] = moves[e.key];
      moveMark(m.id, m.x + dx, m.y + dy);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeMark(m.id);
    }
  }

  // 大きさは、選んでいる印鑑とこれから押す印鑑に使う
  function changeSize(value: number) {
    setSize(value);
    if (selected !== null) setMarks((list) => list.map((m) => (m.id === selected ? { ...m, size: value } : m)));
  }

  async function save() {
    if (marks.length === 0 || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      const bytes = await stampSealMarks(await file.arrayBuffer(), seal, marks);
      savePdf(bytes, stampedFileName(file.name));
      onSaved(`${marks.length}か所に押印して保存しました`);
    } catch (e) {
      setSaveError((e as Error).message || '押印できませんでした');
      setSaving(false);
    }
  }

  const scale = ZOOMS[zoom];
  let status = '押したい場所をタップ（クリック）してください';
  if (marks.length > 0) status = `${marks.length}か所に押しています`;

  return (
    <div className="pdf-preview-backdrop">
      <div className="pdf-preview seal-stamp" role="dialog" aria-modal="true" aria-label={`印鑑を押す（${file.name}）`}>
        <div className="pdf-preview-head">
          <div className="pdf-preview-title">
            <strong>印鑑を押す</strong>
            <span className="seal-stamp-file">{file.name}</span>
          </div>
          <div className="pdf-preview-zoom" role="group" aria-label="拡大・縮小">
            <button
              type="button" className="btn btn-secondary btn-sm" aria-label="縮小"
              disabled={zoom === 0} onClick={() => setZoom((z) => Math.max(0, z - 1))}
            >－</button>
            <span className="pdf-preview-zoom-value">{Math.round(scale * 100)}%</span>
            <button
              type="button" className="btn btn-secondary btn-sm" aria-label="拡大"
              disabled={zoom === ZOOMS.length - 1} onClick={() => setZoom((z) => Math.min(ZOOMS.length - 1, z + 1))}
            >＋</button>
          </div>
          <button
            type="button" className="btn btn-primary btn-sm"
            disabled={marks.length === 0 || saving} onClick={save}
          >
            {saving ? '保存しています…' : '保存'}
          </button>
          <button ref={closeRef} type="button" className="btn btn-secondary btn-sm" disabled={saving} onClick={requestClose}>
            閉じる
          </button>
        </div>

        <div className="seal-stamp-tools">
          <label className="seal-stamp-size">
            大きさ
            <select value={size} onChange={(e) => changeSize(Number(e.target.value))}>
              {SEAL_SIZES_MM.map((mm) => <option key={mm} value={mm}>直径 {mm}mm</option>)}
            </select>
          </label>
          <span className="seal-stamp-status" role="status">{status}</span>
          <span className="seal-stamp-help">
            押した印鑑はドラッグで動かせます。印鑑を選ぶと出る × で消せます。
          </span>
          {saveError && <p className="cloud-message cloud-message-error seal-stamp-error" role="alert">{saveError}</p>}
        </div>

        <div
          className="pdf-preview-body"
          onClick={(e) => { if (!(e.target as Element).closest('.seal-stamp-page')) setSelected(null); }}
        >
          {renderError
            ? <p className="pdf-preview-message" role="status">PDFを表示できませんでした（{renderError}）</p>
            : (
              <div className="pdf-preview-pages" style={{ width: `${scale * 100}%` }}>
                {pages.map((page, n) => (
                  <div
                    key={page.url}
                    className="seal-stamp-page"
                    style={{ aspectRatio: `${page.width} / ${page.height}` }}
                    onClick={(e) => addMark(e, n)}
                    onPointerDown={() => { suppressClick.current = false; }}
                    onPointerMove={(e) => showGhost(e, n)}
                    onPointerLeave={() => setGhost(null)}
                  >
                    <img className="seal-stamp-page-img" src={page.url} alt={`${n + 1}ページ目`} draggable={false} />
                    {ghost?.page === n && (
                      <img className="seal-stamp-ghost" src={seal} alt="" draggable={false} style={placeStyle(ghost.x, ghost.y, size, page)} />
                    )}
                    {marks.filter((m) => m.page === n).map((m) => (
                      <div
                        key={m.id}
                        className={`seal-stamp-item${m.id === selected ? ' is-selected' : ''}`}
                        style={placeStyle(m.x, m.y, m.size, page)}
                      >
                        <div
                          className="seal-stamp-mark"
                          role="button"
                          tabIndex={0}
                          aria-label={`${n + 1}ページ目の印鑑（直径${m.size}mm）。矢印キーで動かし、Deleteキーで消せます`}
                          onPointerDown={(e) => startDrag(e, m)}
                          onPointerMove={moveDrag}
                          onPointerUp={endDrag}
                          onPointerCancel={endDrag}
                          onFocus={() => select(m)}
                          onKeyDown={(e) => onMarkKey(e, m, page)}
                        >
                          <img src={seal} alt="" draggable={false} />
                        </div>
                        {m.id === selected && (
                          <button
                            type="button"
                            className="seal-stamp-remove"
                            aria-label="この印鑑を消す"
                            title="この印鑑を消す"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => removeMark(m.id)}
                          >×</button>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
                {rendering && <p className="pdf-preview-message" role="status">表示しています…</p>}
                {!rendering && pages.length === 0 && <p className="pdf-preview-message" role="status">表示できるページがありません</p>}
              </div>
            )}
        </div>
      </div>
    </div>
  );
}
