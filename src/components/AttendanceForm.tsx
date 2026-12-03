import { useState } from 'react';
import type { AttendanceRecord, AttendanceType, TransferMode, WorkLocation, WorkSettings } from '../types/attendance';
import {
  ATTENDANCE_TYPE_LABELS, WORK_LOCATION_LABELS, HALF_DAY_OFF_TYPES, HALF_TRANSFER_HOLIDAY_TYPES, transferModeOf,
} from '../types/attendance';
import { fmtDateShort, transferDatesOf } from '../utils/completeness';
import {
  generateId, calcWorkMinutes, calcOvertimeMinutes,
  calcLateNightMinutes, calcLateNightOvertimeMinutes, isLateArrival, isEarlyDeparture, formatMinutes, getEffectiveBreak,
  getWorkLocation, calcSiteWorkMinutes, DEFAULT_KISHA_SWITCH_TIME, withFixedNotes, todayStr,
} from '../utils/storage';
import { getHolidayName } from '../utils/holidays';
import TimeSelect from './TimeSelect';

interface Props {
  existingRecord?: AttendanceRecord;
  records: AttendanceRecord[];
  workSettings: WorkSettings;
  onSave: (record: AttendanceRecord) => void;
  onSaveMultiple: (records: AttendanceRecord[]) => void;
  onCancel?: () => void;
}

const today = todayStr;

// 勤務区分（現場・帰社）と在宅を選べる種別。休暇・欠勤などは選べない
const LOCATION_TYPES = new Set<AttendanceType>([
  'work', 'am_leave', 'pm_leave', 'scheduled_holiday_work', 'legal_holiday_work', 'transfer_holiday_work',
  'am_transfer_holiday', 'pm_transfer_holiday',
]);

// 振替休日出勤の振替休日の取り方ごとの案内
const TRANSFER_MODE_HINTS: Record<TransferMode, string> = {
  full: '休日に1日出勤し、振替休日を1日取ります。指定した日を「振替休日」として登録し、休暇申請書を作成する必要があります。',
  split: '休日に1日出勤し、振替休日を半日ずつ2回に分けて取ります。指定した2日をそれぞれ「午前振休」か「午後振休」として登録し、休暇申請書を作成する必要があります。',
  half: '休日に半日出勤し、振替休日を半日取ります。指定した日を「午前振休」か「午後振休」として登録し、休暇申請書を作成する必要があります。',
};

export default function AttendanceForm({ existingRecord, records, workSettings, onSave, onSaveMultiple, onCancel }: Props) {
  const [date, setDate] = useState(existingRecord?.date ?? today());
  const [type, setType] = useState<AttendanceType>(existingRecord?.type ?? 'work');
  const [clockIn, setClockIn] = useState(existingRecord?.clockIn ?? workSettings.standardStartTime);
  const [clockOut, setClockOut] = useState(existingRecord?.clockOut ?? workSettings.standardEndTime);
  const [breakMinutes, setBreakMinutes] = useState(String(existingRecord?.breakMinutes ?? 60));
  // 帰社・在宅の日は備考に定型文を入れて見せる（勤務表PDFの備考と同じ内容）
  const [notes, setNotes] = useState(() => {
    const n = existingRecord?.notes ?? '';
    const loc = existingRecord ? getWorkLocation(existingRecord) : 'site';
    const remote = !!existingRecord?.workFromHome;
    return loc !== 'site' || remote ? withFixedNotes(n, loc, remote || undefined) : n;
  });
  const [error, setError] = useState('');
  const [useCustomTime, setUseCustomTime] = useState(
    !!(existingRecord?.customStartTime || existingRecord?.customEndTime)
  );
  const [customStartTime, setCustomStartTime] = useState(existingRecord?.customStartTime ?? '');
  const [customEndTime, setCustomEndTime] = useState(existingRecord?.customEndTime ?? '');
  const [useRange, setUseRange] = useState(false);
  const [dateTo, setDateTo] = useState(existingRecord?.date ?? today());
  const [skipWeekends, setSkipWeekends] = useState(true);
  const [noTransport, setNoTransport]   = useState(existingRecord?.noTransport ?? false);
  const [workFromHome, setWorkFromHome] = useState(existingRecord?.workFromHome ?? false);
  const [workLocation, setWorkLocation] = useState<WorkLocation>(existingRecord ? getWorkLocation(existingRecord) : 'site');
  const [kishaSwitchTime, setKishaSwitchTime] = useState(existingRecord?.kishaSwitchTime ?? DEFAULT_KISHA_SWITCH_TIME);
  const [transferDate, setTransferDate] = useState(existingRecord?.transferDate ?? '');
  const [transferDate2, setTransferDate2] = useState(existingRecord?.transferDate2 ?? '');
  const [transferMode, setTransferMode] = useState<TransferMode>(
    existingRecord?.type === 'transfer_holiday_work' ? transferModeOf(existingRecord) : 'full',
  );

  function buildDateRange(from: string, to: string): string[] {
    const dates: string[] = [];
    const [fy, fm, fd] = from.split('-').map(Number);
    const [ty, tm, td] = to.split('-').map(Number);
    const end = new Date(ty, tm - 1, td);
    for (let d = new Date(fy, fm - 1, fd); d <= end; d.setDate(d.getDate() + 1)) {
      const dow = d.getDay();
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      const ds = `${y}-${m}-${day}`;
      if (skipWeekends && (dow === 0 || dow === 6)) continue;
      if (skipWeekends && getHolidayName(ds)) continue;
      dates.push(ds);
    }
    return dates;
  }

  const rangeCount = useRange && dateTo >= date ? buildDateRange(date, dateTo).length : 0;

  const needsTime = type === 'work' || type === 'absence' || type === 'am_leave' || type === 'pm_leave'
    || type === 'scheduled_holiday_work' || type === 'legal_holiday_work' || type === 'transfer_holiday_work'
    || HALF_TRANSFER_HOLIDAY_TYPES.has(type);
  const isTransferWork = type === 'transfer_holiday_work';
  // 半日休む日（午前休・午後休・午前振休・午後振休）。遅刻・早退は見ず、この日の基準時間も変えない
  const isHalfLeave = HALF_DAY_OFF_TYPES.has(type);
  // 遅刻・早退を見ない日（半日休む日と、半日の振替休日出勤）
  const skipLateEarly = isHalfLeave || (isTransferWork && transferMode === 'half');
  const canToggleNoTransport = needsTime && type !== 'absence';
  const canSetLocation = LOCATION_TYPES.has(type);
  const isHalfKisha = workLocation === 'am_kisha' || workLocation === 'pm_kisha';

  // 勤務区分を変えたら備考の先頭の定型文も差し替える（手入力した部分は残す）
  function handleWorkLocationChange(loc: WorkLocation) {
    setWorkLocation(loc);
    setNotes(withFixedNotes(notes, loc, workFromHome || undefined));
  }

  // 在宅にしたら備考の先頭に「＊」を入れ、外したら消す（手入力した部分は残す）
  function handleWorkFromHomeChange(remote: boolean) {
    setWorkFromHome(remote);
    setNotes(withFixedNotes(notes, workLocation, remote));
  }

  // 勤務区分・在宅を選べない種別にしたら定型文を外し、選べる種別に戻したら入れ直す
  function handleTypeChange(t: AttendanceType) {
    setType(t);
    if (workLocation === 'site' && !workFromHome) return;
    setNotes(LOCATION_TYPES.has(t)
      ? withFixedNotes(notes, workLocation, workFromHome || undefined)
      : withFixedNotes(notes, 'site', workFromHome ? false : undefined));
  }

  // 種別の一覧から選んだとき。午前振休・午後振休は、午前休・午後休のクイック入力と同じ時刻を入れておく
  function handleTypeSelect(t: AttendanceType) {
    if (t === type) return;
    if (t === 'am_transfer_holiday') {
      setClockIn('13:00');
      setClockOut(workSettings.standardEndTime);
      setBreakMinutes('0');
    } else if (t === 'pm_transfer_holiday') {
      setClockIn(workSettings.standardStartTime);
      setClockOut('12:00');
      setBreakMinutes('0');
    }
    handleTypeChange(t);
  }

  const siteMins = canSetLocation && isHalfKisha && clockIn && clockOut
    ? calcSiteWorkMinutes({
        id: '', date, type, clockIn, clockOut,
        breakMinutes: parseInt(breakMinutes) || 0, workLocation, kishaSwitchTime,
      })
    : null;

  const effectiveStart = (useCustomTime && customStartTime) ? customStartTime : workSettings.standardStartTime;
  const effectiveEnd = (useCustomTime && customEndTime) ? customEndTime : workSettings.standardEndTime;

  // リアルタイム計算
  const calc = (() => {
    if (!needsTime || !clockIn || !clockOut) return null;
    const rawBreak = parseInt(breakMinutes) || 0;
    const effBreak = getEffectiveBreak(type, clockIn, clockOut, rawBreak);
    const work = calcWorkMinutes(clockIn, clockOut, effBreak);
    if (work <= 0) return null;
    return {
      work,
      overtime: calcOvertimeMinutes(work),
      lateNight: calcLateNightMinutes(clockIn, clockOut),
      lateNightOvertime: calcLateNightOvertimeMinutes(type, clockIn, clockOut, effBreak),
      late: !skipLateEarly && isLateArrival(clockIn, effectiveStart),
      early: !skipLateEarly && isEarlyDeparture(clockOut, effectiveEnd, clockIn),
    };
  })();

  function fillStandard() {
    handleTypeChange('work');
    setClockIn(workSettings.standardStartTime);
    setClockOut(workSettings.standardEndTime);
    setBreakMinutes('60');
  }

  function fillAmLeave() {
    handleTypeChange('am_leave');
    setClockIn('13:00');
    setClockOut(workSettings.standardEndTime);
    setBreakMinutes('0');
  }

  function fillPmLeave() {
    handleTypeChange('pm_leave');
    setClockIn(workSettings.standardStartTime);
    setClockOut('12:00');
    setBreakMinutes('0');
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');

    if (useRange && dateTo < date) {
      setError('終了日は開始日以降にしてください');
      return;
    }

    if (needsTime) {
      if (!clockIn) { setError('出勤時間を入力してください'); return; }
      if (!clockOut) { setError('退勤時間を入力してください'); return; }
      if (breakMinutes === '' || isNaN(parseInt(breakMinutes))) {
        setError('休憩時間を入力してください');
        return;
      }
      const rawMins = calcWorkMinutes(clockIn, clockOut, 0);
      if (rawMins <= 0) {
        setError('退勤時間は出勤時間より後にしてください');
        return;
      }
      if (rawMins > 6 * 60 && parseInt(breakMinutes) < 60) {
        setError('勤務時間が6時間を超える場合は60分以上の休憩が必要です');
        return;
      }
    }

    const baseRecord = {
      type,
      clockIn: needsTime ? clockIn || undefined : undefined,
      clockOut: needsTime ? clockOut || undefined : undefined,
      breakMinutes: needsTime ? parseInt(breakMinutes) || 0 : 0,
      notes: notes || undefined,
      customStartTime: useCustomTime && customStartTime ? customStartTime : undefined,
      customEndTime: useCustomTime && customEndTime ? customEndTime : undefined,
      noTransport: canToggleNoTransport ? noTransport : undefined,
      workFromHome: canSetLocation && workFromHome ? true : undefined,
      workLocation: canSetLocation && workLocation !== 'site' ? workLocation : undefined,
      kishaSwitchTime: canSetLocation && isHalfKisha ? kishaSwitchTime : undefined,
      transferDate: isTransferWork ? transferDate : undefined,
      transferDate2: isTransferWork && transferMode === 'split' ? transferDate2 : undefined,
      transferHalfWork: isTransferWork && transferMode === 'half' ? true : undefined,
    };

    // 振替休日出勤：代わりに取得する振替休日の日付が必須（半日ずつ2回に分けるときは2日とも）
    if (isTransferWork) {
      if (useRange) { setError('振替休日出勤は1日ずつ登録してください（振替休日の日付を指定するため）'); return; }
      const isSplit = transferMode === 'split';
      if (!transferDate) { setError(isSplit ? '1回目の振替休日の日付を入力してください' : '振替休日の日付を入力してください'); return; }
      if (isSplit && !transferDate2) { setError('2回目の振替休日の日付を入力してください'); return; }
      const dates = isSplit ? [transferDate, transferDate2] : [transferDate];
      if (dates.includes(date)) { setError('振替休日には出勤日と異なる日付を指定してください'); return; }
      if (isSplit && transferDate === transferDate2) {
        setError('2回の振替休日には別々の日付を指定してください（同じ日に午前・午後とも休むときは、取り方を「1日」にしてください）');
        return;
      }
      const wantHalf = transferMode !== 'full';
      for (const d of dates) {
        const duplicate = records.find((r) =>
          r.type === 'transfer_holiday_work' && r.id !== existingRecord?.id && transferDatesOf(r).includes(d));
        if (duplicate) {
          setError(`${fmtDateShort(d)} は ${fmtDateShort(duplicate.date)} の振替休日出勤の振替休日として指定済みです`);
          return;
        }
        const target = records.find((r) => r.date === d);
        if (target && wantHalf && !HALF_TRANSFER_HOLIDAY_TYPES.has(target.type)) {
          setError(`${fmtDateShort(d)} には「${ATTENDANCE_TYPE_LABELS[target.type]}」が登録されています。半日の振替休日なので、午前振休か午後振休に変更してから指定してください`);
          return;
        }
        if (target && !wantHalf && target.type !== 'transfer_holiday') {
          setError(`${fmtDateShort(d)} には「${ATTENDANCE_TYPE_LABELS[target.type]}」が登録されています。振替休日に変更してから指定してください`);
          return;
        }
      }
    }

    // 一括登録
    if (useRange && dateTo >= date) {
      const dates = buildDateRange(date, dateTo);
      if (dates.length === 0) { setError('対象日がありません'); return; }
      onSaveMultiple(dates.map((d) => ({ id: generateId(), date: d, ...baseRecord })));
      return;
    }

    // 法定休日出勤：新規登録時のみ同週 月〜土 の出勤記録を確認
    if (type === 'legal_holiday_work' && !existingRecord) {
      const WORK_TYPES = new Set([
        'work', 'am_leave', 'pm_leave', 'scheduled_holiday_work', 'transfer_holiday_work', 'am_transfer_holiday', 'pm_transfer_holiday',
      ]);
      const recordMap = new Map(records.map((r) => [r.date, r]));
      const [y, m, d] = date.split('-').map(Number);
      const target = new Date(y, m - 1, d);
      const dow = target.getDay();
      const monday = new Date(y, m - 1, d - (dow === 0 ? 6 : dow - 1));
      const DOW_JA = ['月', '火', '水', '木', '金', '土'];
      const missing: string[] = [];
      for (let i = 0; i < 6; i++) {
        const day = new Date(monday);
        day.setDate(monday.getDate() + i);
        const ds = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
        const rec = recordMap.get(ds);
        if (!rec || !WORK_TYPES.has(rec.type)) {
          missing.push(`${day.getMonth() + 1}/${day.getDate()}(${DOW_JA[i]})`);
        }
      }
      if (missing.length > 0) {
        setError(`法定休日出勤は月〜土すべての出勤記録が必要です。未登録: ${missing.join('、')}`);
        return;
      }
    }

    onSave({ id: existingRecord?.id ?? generateId(), date, ...baseRecord });
  }

  return (
    <form className="attendance-form" onSubmit={handleSubmit}>
      <h2>{existingRecord ? '勤怠編集' : '勤怠入力'}</h2>

      <div className="quick-fill">
        <span className="quick-fill-label">クイック入力</span>
        <button type="button" className="btn-quick" onClick={fillStandard}>定時 {workSettings.standardStartTime}〜{workSettings.standardEndTime}</button>
        <button type="button" className="btn-quick btn-quick-am" onClick={fillAmLeave}>午前休</button>
        <button type="button" className="btn-quick btn-quick-pm" onClick={fillPmLeave}>午後休</button>
      </div>

      {!existingRecord && (
        <div className="form-row form-row-check">
          <label className="range-toggle">
            <input
              type="checkbox"
              checked={useRange}
              onChange={(e) => {
                setUseRange(e.target.checked);
                if (e.target.checked) setDateTo(date);
              }}
            />
            日付範囲で一括登録
          </label>
        </div>
      )}

      <div className="form-row">
        <label>{useRange ? '開始日' : '日付'}</label>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
      </div>

      {useRange && (
        <>
          <div className="form-row">
            <label>終了日</label>
            <input
              type="date"
              value={dateTo}
              min={date}
              onChange={(e) => setDateTo(e.target.value)}
            />
            {dateTo >= date && rangeCount > 0 && (
              <span className="range-count">{rangeCount}日間</span>
            )}
          </div>
          <div className="form-row form-row-check">
            <label className="range-toggle">
              <input
                type="checkbox"
                checked={skipWeekends}
                onChange={(e) => setSkipWeekends(e.target.checked)}
              />
              土日・祝日を除く
            </label>
          </div>
        </>
      )}

      <div className="form-row">
        <label>種別</label>
        <select value={type} onChange={(e) => handleTypeSelect(e.target.value as AttendanceType)}>
          {(Object.entries(ATTENDANCE_TYPE_LABELS) as [AttendanceType, string][]).map(([v, l]) => (
            <option key={v} value={v}>{l}</option>
          ))}
        </select>
      </div>

      {isTransferWork && (
        <>
          <div className="form-row">
            <label id="transfer-work-label">出勤</label>
            <div className="segmented" role="radiogroup" aria-labelledby="transfer-work-label">
              {([['full', '1日'], ['half', '半日']] as const).map(([v, l]) => {
                const active = v === 'half' ? transferMode === 'half' : transferMode !== 'half';
                return (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`segmented-item ${active ? 'active' : ''}`}
                    onClick={() => { if (!active) setTransferMode(v); }}
                  >
                    {l}
                  </button>
                );
              })}
            </div>
          </div>
          {transferMode !== 'half' && (
            <div className="form-row">
              <label id="transfer-mode-label">振替休日の取り方</label>
              <div className="segmented" role="radiogroup" aria-labelledby="transfer-mode-label">
                {([['full', '1日'], ['split', '半日×2回']] as const).map(([v, l]) => (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={transferMode === v}
                    className={`segmented-item ${transferMode === v ? 'active' : ''}`}
                    onClick={() => setTransferMode(v)}
                  >
                    {l}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="form-row">
            <label>
              {transferMode === 'split' ? '振替休日（1回目・半日）' : transferMode === 'half' ? '振替休日（半日）' : '振替休日'}
            </label>
            <input type="date" value={transferDate} onChange={(e) => setTransferDate(e.target.value)} />
          </div>
          {transferMode === 'split' && (
            <div className="form-row">
              <label>振替休日（2回目・半日）</label>
              <input type="date" value={transferDate2} onChange={(e) => setTransferDate2(e.target.value)} />
            </div>
          )}
          <p className="form-hint">{TRANSFER_MODE_HINTS[transferMode]}</p>
        </>
      )}
      {HALF_TRANSFER_HOLIDAY_TYPES.has(type) && (
        <p className="form-hint">
          {type === 'am_transfer_holiday' ? '午前を振替休日として休み、午後に勤務する日です。' : '午後を振替休日として休み、午前に勤務する日です。'}
          勤務した時間を入力してください。振替休日出勤の入力で、出勤を「半日」にするか振替休日の取り方を「半日×2回」にして、この日を指定してください。
        </p>
      )}

      {canSetLocation && (
        <div className="form-row form-row-check">
          <label className="range-toggle">
            <input
              type="checkbox"
              checked={workFromHome}
              onChange={(e) => handleWorkFromHomeChange(e.target.checked)}
            />
            在宅勤務（備考の先頭に「＊」が入ります）
          </label>
        </div>
      )}

      {canToggleNoTransport && (
        <div className="form-row form-row-check">
          <label className="range-toggle">
            <input
              type="checkbox"
              checked={noTransport}
              onChange={(e) => setNoTransport(e.target.checked)}
            />
            交通費なし（在宅勤務・徒歩圏内など）
          </label>
        </div>
      )}

      {canSetLocation && (
        <div className="form-row">
          <label id="work-location-label">勤務区分</label>
          <div className="segmented" role="radiogroup" aria-labelledby="work-location-label">
            {(Object.entries(WORK_LOCATION_LABELS) as [WorkLocation, string][]).map(([v, l]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={workLocation === v}
                className={`segmented-item ${workLocation === v ? 'active' : ''}`}
                onClick={() => handleWorkLocationChange(v)}
              >
                {l}
              </button>
            ))}
          </div>
        </div>
      )}
      {canSetLocation && isHalfKisha && (
        <div className="form-row">
          <label>{workLocation === 'pm_kisha' ? '帰社時刻' : '現場到着時刻'}</label>
          <TimeSelect value={kishaSwitchTime} onChange={setKishaSwitchTime} minuteStep={5} ariaLabel="現場と自社の切替時刻" />
          {siteMins !== null && calc && (
            <span className="range-count">現場 {formatMinutes(siteMins)} / 自社 {formatMinutes(calc.work - siteMins)}</span>
          )}
        </div>
      )}
      {canSetLocation && workLocation !== 'site' && (
        <p className="form-hint">
          {workLocation === 'kisha'
            ? 'この日の勤務時間は検算（現場の総勤務時間）に含めません。'
            : workLocation === 'pm_kisha'
              ? '出勤〜帰社時刻を現場の勤務時間として検算に含めます（12:00-13:00は休憩として除外）。'
              : '現場到着時刻〜退勤を現場の勤務時間として検算に含めます（12:00-13:00は休憩として除外）。'}
        </p>
      )}

      {needsTime && (
        <>
          <div className="form-row">
            <label>出勤時間 <span className="std-hint">(基準 {effectiveStart})</span></label>
            <TimeSelect value={clockIn} onChange={setClockIn} minuteStep={5} ariaLabel="出勤時間" />
          </div>
          <div className="form-row">
            <label>退勤時間 <span className="std-hint">(基準 {effectiveEnd})</span></label>
            <TimeSelect value={clockOut} onChange={setClockOut} minuteStep={5} ariaLabel="退勤時間" />
          </div>
          <div className="form-row">
            <label>休憩時間（分）</label>
            <input
              type="number"
              min={0}
              max={480}
              value={breakMinutes}
              onChange={(e) => setBreakMinutes(e.target.value)}
            />
          </div>
        </>
      )}

      {needsTime && !isHalfLeave && (
        <div className="custom-time-section">
          <label className="custom-time-toggle">
            <input
              type="checkbox"
              checked={useCustomTime}
              onChange={(e) => {
                setUseCustomTime(e.target.checked);
                if (e.target.checked) {
                  if (!customStartTime) setCustomStartTime(clockIn);
                  if (!customEndTime) setCustomEndTime(clockOut);
                } else {
                  setCustomStartTime('');
                  setCustomEndTime('');
                }
              }}
            />
            この日の基準時間を変更する
          </label>
          {useCustomTime && (
            <div className="custom-time-fields">
              <div className="form-row">
                <label>基準 出勤時間</label>
                <TimeSelect value={customStartTime || workSettings.standardStartTime} onChange={setCustomStartTime} minuteStep={5} ariaLabel="この日の基準出勤時間" />
              </div>
              <div className="form-row">
                <label>基準 退勤時間</label>
                <TimeSelect value={customEndTime || workSettings.standardEndTime} onChange={setCustomEndTime} minuteStep={5} ariaLabel="この日の基準退勤時間" />
              </div>
            </div>
          )}
        </div>
      )}

      <div className="form-row">
        <label>備考</label>
        <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="任意" />
      </div>

      {error && <p className="form-error">{error}</p>}

      {/* リアルタイム計算プレビュー */}
      {calc && (
        <div className="calc-preview">
          <div className="calc-row">
            <span className="calc-label">労働時間</span>
            <span className="calc-val">{formatMinutes(calc.work)}</span>
          </div>
          <div className="calc-row">
            <span className="calc-label">残業時間</span>
            <span className={`calc-val ${calc.overtime > 0 ? 'val-overtime' : ''}`}>
              {calc.overtime > 0 ? formatMinutes(calc.overtime) : 'なし'}
            </span>
          </div>
          <div className="calc-row">
            <span className="calc-label">深夜時間</span>
            <span className={`calc-val ${calc.lateNight > 0 ? 'val-latenight' : ''}`}>
              {calc.lateNight > 0 ? formatMinutes(calc.lateNight) : 'なし'}
            </span>
          </div>
          <div className="calc-row">
            <span className="calc-label">深夜残業</span>
            <span className={`calc-val ${calc.lateNightOvertime > 0 ? 'val-latenight' : ''}`}>
              {calc.lateNightOvertime > 0 ? formatMinutes(calc.lateNightOvertime) : 'なし'}
            </span>
          </div>
          <div className="calc-row">
            <span className="calc-label">遅刻 / 早退</span>
            <span className="calc-val">
              {calc.late && <span className="badge badge-late">遅刻</span>}
              {calc.early && <span className="badge badge-early">早退</span>}
              {!calc.late && !calc.early && <span className="text-ok">なし</span>}
            </span>
          </div>
        </div>
      )}

      <div className="form-actions">
        <button type="submit" className="btn btn-primary">
          {useRange && rangeCount > 0 ? `${rangeCount}件 一括登録` : '保存'}
        </button>
        {onCancel && <button type="button" className="btn btn-secondary" onClick={onCancel}>キャンセル</button>}
      </div>
    </form>
  );
}
