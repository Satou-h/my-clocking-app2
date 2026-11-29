import { useState } from 'react';
import type { WorkSettings } from '../types/attendance';
import type { UserProfile } from '../utils/storage';
import { loadTheme, saveTheme, type Theme } from '../utils/theme';
import { fmtJaDate } from '../utils/skillAuto';
import TimeSelect from './TimeSelect';
import CloudSyncPanel from './CloudSyncPanel';

interface Props {
  settings: WorkSettings;
  userProfile: UserProfile;
  fullName: string;
  // 管理者のとき: 「ユーザー管理」を開く（社員番号・氏名はそこで変える）
  onOpenMembers?: () => void;
  onWorkTimeChange: (key: 'standardStartTime' | 'standardEndTime', value: string) => void;
}

const THEME_OPTIONS: { value: Theme; label: string }[] = [
  { value: 'auto', label: '自動' },
  { value: 'light', label: 'ライト' },
  { value: 'dark', label: 'ダーク' },
];

export default function WorkSettingsForm({
  settings, userProfile, fullName, onOpenMembers, onWorkTimeChange,
}: Props) {
  const { standardStartTime: startTime, standardEndTime: endTime } = settings;
  const [theme, setTheme] = useState<Theme>(loadTheme);

  function handleThemeChange(next: Theme) {
    setTheme(next);
    saveTheme(next);
  }

  return (
    <div className="work-settings-form">
      <h2>設定</h2>

      <CloudSyncPanel />

      <h3>社員情報</h3>
      <p className="hint">
        勤務表・交通費・作業報告書・申請書・スキル表のPDFに印字されます。生年月日・入社日からは、スキル表の年齢・勤務年数を自動で出します。
        印鑑の文字は「印鑑」の画面で設定します（設定するまで提出できません）。
        社員番号・氏名・生年月日・入社日は管理者が「ユーザー管理」で設定します。
      </p>
      <div className="settings-info settings-profile">
        <div className="info-grid">
          <div className="info-item">
            <span className="info-label">社員番号</span>
            <span className="info-value">{userProfile.employeeId.trim() || '未設定'}</span>
          </div>
          <div className="info-item">
            <span className="info-label">氏名</span>
            <span className="info-value">{fullName.trim() || userProfile.lastName.trim() || '未設定'}</span>
          </div>
          <div className="info-item">
            <span className="info-label">生年月日</span>
            <span className="info-value">{fmtJaDate(userProfile.birthDate) || '未設定'}</span>
          </div>
          <div className="info-item">
            <span className="info-label">入社日</span>
            <span className="info-value">{fmtJaDate(userProfile.hireDate) || '未設定'}</span>
          </div>
        </div>
      </div>
      {onOpenMembers && (
        <div className="form-actions settings-profile-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenMembers}>ユーザー管理で変更する</button>
        </div>
      )}

      <h3>勤務時間</h3>
      <p className="hint">この時間を基準に遅刻・早退・残業・深夜時間を計算します。</p>
      <div className="form-row">
        <label>基準時間</label>
        <div className="time-range">
          <TimeSelect
            value={startTime}
            onChange={(v) => onWorkTimeChange('standardStartTime', v)}
            minuteStep={5}
            ariaLabel="基準出勤時間"
          />
          <span>〜</span>
          <TimeSelect
            value={endTime}
            onChange={(v) => onWorkTimeChange('standardEndTime', v)}
            minuteStep={5}
            ariaLabel="基準退勤時間"
          />
        </div>
      </div>

      <div className="settings-info">
        <div className="info-grid">
          <div className="info-item">
            <span className="info-label">基準時間</span>
            <span className="info-value">{startTime} 〜 {endTime}</span>
          </div>
          <div className="info-item">
            <span className="info-label">所定労働時間</span>
            <span className="info-value">
              {calcStandardHours(startTime, endTime)}
            </span>
          </div>
          <div className="info-item">
            <span className="info-label">残業判定</span>
            <span className="info-value">8時間超過分</span>
          </div>
          <div className="info-item">
            <span className="info-label">深夜時間帯</span>
            <span className="info-value">22:00 〜 翌5:00</span>
          </div>
          <div className="info-item">
            <span className="info-label">遅刻判定</span>
            <span className="info-value">標準出勤時間を過ぎた出勤</span>
          </div>
          <div className="info-item">
            <span className="info-label">早退判定</span>
            <span className="info-value">標準退勤時間より早い退勤</span>
          </div>
        </div>
      </div>

      <h3>表示</h3>
      <div className="form-row">
        <label id="settings-theme-label">テーマ</label>
        <div className="segmented" role="radiogroup" aria-labelledby="settings-theme-label">
          {THEME_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={theme === opt.value}
              className={`segmented-item ${theme === opt.value ? 'active' : ''}`}
              onClick={() => handleThemeChange(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
      <p className="form-hint">「自動」は端末のダークモード設定に合わせます。</p>
      {/* 勤怠・交通費をまとめて消す操作は、誤ってデータを失わないよう置かない（削除は各画面で1件ずつ行う） */}
    </div>
  );
}

function calcStandardHours(start: string, end: string): string {
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  const mins = (eh * 60 + em) - (sh * 60 + sm);
  if (mins <= 0) return '-';
  return `${Math.floor(mins / 60)}時間${mins % 60 > 0 ? `${mins % 60}分` : ''}`;
}
