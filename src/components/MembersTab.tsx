import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ROLES, ROLE_LABELS, checkProfileDates, createAccount, firstNameOf, generatePassword, joinFullName, listMembers,
  setMemberPassword, setRole as saveRole, setSubmissionExempt, updateMemberProfile, type Member, type MemberProfile, type MemberRole,
} from '../utils/members';
import { applyOwnProfile, useCloudState } from '../utils/cloudSync';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function displayName(m: Member): string {
  return m.fullName.trim() || m.lastName.trim() || '（氏名未設定）';
}

function fmtDate(iso: string | null): string {
  if (!iso) return 'まだログインしていません';
  const d = new Date(iso);
  return `最終ログイン ${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

type Message = { error: boolean; text: string } | null;

// 今日（YYYY-MM-DD。生年月日の入力欄の上限に使う）
function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 生年月日・入社日の入力欄（スキル表の年齢・勤務年数に使う。空にすると未設定） */
function DateFields({ idPrefix, birthDate, hireDate, disabled, onBirthDate, onHireDate }: {
  idPrefix: string; birthDate: string; hireDate: string; disabled?: boolean;
  onBirthDate: (v: string) => void; onHireDate: (v: string) => void;
}) {
  return (
    <>
      <div className="form-row">
        <label htmlFor={`${idPrefix}-birth-date`}>生年月日</label>
        <input
          id={`${idPrefix}-birth-date`}
          type="date"
          min="1900-01-01"
          max={todayStr()}
          disabled={disabled}
          value={birthDate}
          onChange={(e) => onBirthDate(e.target.value)}
        />
      </div>
      <div className="form-row">
        <label htmlFor={`${idPrefix}-hire-date`}>入社日</label>
        <input
          id={`${idPrefix}-hire-date`}
          type="date"
          min="1900-01-01"
          max="2100-12-31"
          disabled={disabled}
          value={hireDate}
          onChange={(e) => onHireDate(e.target.value)}
        />
      </div>
    </>
  );
}

function MessageLine({ message }: { message: Message }) {
  if (!message) return null;
  return (
    <p className={`cloud-message ${message.error ? 'cloud-message-error' : ''}`} role={message.error ? 'alert' : 'status'}>
      {message.text}
    </p>
  );
}

/** ほかの人のパスワードを変える欄（変えたら新しいパスワードを本人に伝える） */
function PasswordForm({ member, onDone, onCancel }: {
  member: Member; onDone: (password: string) => void; onCancel: () => void;
}) {
  const [password, setPassword] = useState(() => generatePassword());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = `member-new-password-${member.userId}`;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!window.confirm(
      `${displayName(member)}さんのパスワードを変えます。\n今のパスワードではログインできなくなります。よろしいですか？`,
    )) return;
    setBusy(true);
    setError(null);
    try {
      await setMemberPassword(member.userId, password);
      onDone(password);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <form className="member-subform" onSubmit={handleSubmit}>
      <div className="form-row">
        <label htmlFor={inputId}>新しいパスワード</label>
        <div className="member-password">
          <input
            id={inputId}
            type="text"
            required
            minLength={6}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => setPassword(generatePassword())}
          >
            作り直す
          </button>
        </div>
      </div>
      <p className="form-hint">6文字以上。変えたら、新しいパスワードを本人に伝えてください</p>
      {error && <p className="cloud-message cloud-message-error" role="alert">{error}</p>}
      <div className="cloud-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          {busy ? '変更中…' : 'パスワードを変える'}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onCancel}>やめる</button>
      </div>
    </form>
  );
}

/** 社員番号・苗字・名前・生年月日・入社日を変える欄（書類の氏名・PDF のファイル名・印鑑・スキル表の年齢と勤務年数に使う） */
function ProfileForm({ member, onDone, onCancel }: {
  member: Member; onDone: (profile: MemberProfile) => void; onCancel: () => void;
}) {
  const [employeeId, setEmployeeId] = useState(member.employeeId);
  const [lastName, setLastName] = useState(member.lastName);
  const [firstName, setFirstName] = useState(() => firstNameOf(member.fullName, member.lastName));
  const [birthDate, setBirthDate] = useState(member.birthDate);
  const [hireDate, setHireDate] = useState(member.hireDate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = (field: string) => `member-${field}-${member.userId}`;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!lastName.trim() || !firstName.trim()) {
      setError('苗字と名前を入力してください');
      return;
    }
    const dateError = checkProfileDates(birthDate, hireDate);
    if (dateError) {
      setError(dateError);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onDone(await updateMemberProfile(member.userId, { employeeId, lastName, firstName, birthDate, hireDate }));
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <form className="member-subform" onSubmit={handleSubmit}>
      <div className="form-row">
        <label htmlFor={inputId('employee-id')}>社員番号</label>
        <input
          id={inputId('employee-id')}
          type="text"
          maxLength={20}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          value={employeeId}
          onChange={(e) => setEmployeeId(e.target.value)}
          placeholder="例: SS00"
        />
      </div>
      <div className="form-row">
        <label htmlFor={inputId('last-name')}>苗字</label>
        <input
          id={inputId('last-name')}
          type="text"
          required
          maxLength={20}
          autoComplete="off"
          disabled={busy}
          value={lastName}
          onChange={(e) => setLastName(e.target.value)}
          placeholder="例: 佐藤"
        />
      </div>
      <div className="form-row">
        <label htmlFor={inputId('first-name')}>名前</label>
        <input
          id={inputId('first-name')}
          type="text"
          required
          maxLength={20}
          autoComplete="off"
          disabled={busy}
          value={firstName}
          onChange={(e) => setFirstName(e.target.value)}
          placeholder="例: 太郎"
        />
      </div>
      <DateFields
        idPrefix={inputId('profile')}
        birthDate={birthDate}
        hireDate={hireDate}
        disabled={busy}
        onBirthDate={setBirthDate}
        onHireDate={setHireDate}
      />
      <p className="form-hint">
        氏名は勤務表・交通費・作業報告書・申請書・スキル表と、PDFのファイル名・印鑑（苗字）に使います。
        生年月日・入社日は、スキル表の年齢・勤務年数の計算に使います
      </p>
      {error && <p className="cloud-message cloud-message-error" role="alert">{error}</p>}
      <div className="cloud-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          {busy ? '保存中…' : '保存'}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onCancel}>やめる</button>
      </div>
    </form>
  );
}

/** 一覧の1人分（社員情報・役割を変えて保存する。自分以外はパスワードも変えられる） */
function MemberCard({ member, isYou, onSaved, onProfileSaved }: {
  member: Member; isYou: boolean; onSaved: (role: MemberRole, roleChanged: boolean) => Promise<void>;
  onProfileSaved: (profile: MemberProfile) => Promise<void>;
}) {
  const [role, setRole] = useState<MemberRole>(member.role);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [changingPassword, setChangingPassword] = useState(false);
  const [changingProfile, setChangingProfile] = useState(false);
  // 読み直した一覧で役割が変わっていたら、選択をその内容に戻す
  const [loadedRole, setLoadedRole] = useState(member.role);
  if (loadedRole !== member.role) {
    setLoadedRole(member.role);
    setRole(member.role);
  }
  const [exempt, setExempt] = useState(member.submissionExempt);
  const [loadedExempt, setLoadedExempt] = useState(member.submissionExempt);
  if (loadedExempt !== member.submissionExempt) {
    setLoadedExempt(member.submissionExempt);
    setExempt(member.submissionExempt);
  }
  const roleChanged = role !== member.role;
  const exemptChanged = exempt !== member.submissionExempt;
  const changed = roleChanged || exemptChanged;

  async function handleSave() {
    if (isYou && member.role === 'admin' && role !== 'admin' && !window.confirm(
      '自分を管理者から外すと、この画面を使えなくなります。よろしいですか？',
    )) return;
    setBusy(true);
    setMessage(null);
    try {
      if (exemptChanged) await setSubmissionExempt(member.userId, exempt);
      if (roleChanged) await saveRole(member.userId, role);
      setMessage({ error: false, text: '保存しました' });
      await onSaved(role, roleChanged);
    } catch (e) {
      setMessage({ error: true, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="member-card">
      <div className="member-head">
        <strong className="member-name">
          {displayName(member)}
          {member.employeeId
            ? <span className="member-employee-id">{member.employeeId}</span>
            : <span className="member-employee-id-unset">社員番号 未設定</span>}
          {(!member.birthDate || !member.hireDate) && (
            <span className="member-employee-id-unset">
              {!member.birthDate && !member.hireDate ? '生年月日・入社日' : !member.birthDate ? '生年月日' : '入社日'} 未設定
            </span>
          )}
          {member.submissionExempt && <span className="member-exempt-tag">提出不要</span>}
          {isYou && <span className="member-you">あなた</span>}
        </strong>
        <span className="member-meta">{member.email}</span>
        <span className="member-meta">{fmtDate(member.lastSignInAt)}</span>
      </div>
      <div className="member-controls">
        <label className="member-field">
          <span>役割</span>
          <select value={role} onChange={(e) => setRole(e.target.value as MemberRole)} disabled={busy}>
            {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
          </select>
        </label>
        <label className="member-exempt" title="管理だけで書類を出さない人は、「メンバーの提出」の一覧などから外します">
          <input type="checkbox" checked={exempt} disabled={busy} onChange={(e) => setExempt(e.target.checked)} />
          提出不要
        </label>
        <button type="button" className="btn btn-primary btn-sm member-save" disabled={!changed || busy} onClick={handleSave}>
          {busy ? '保存中…' : '保存'}
        </button>
        <div className="member-toggles">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-expanded={changingProfile}
            onClick={() => { setChangingProfile(!changingProfile); setChangingPassword(false); setMessage(null); }}
          >
            社員情報を変更
          </button>
          {!isYou && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-expanded={changingPassword}
              onClick={() => { setChangingPassword(!changingPassword); setChangingProfile(false); setMessage(null); }}
            >
              パスワードを変更
            </button>
          )}
        </div>
      </div>
      {changingProfile && (
        <ProfileForm
          member={member}
          onCancel={() => setChangingProfile(false)}
          onDone={(profile) => {
            setChangingProfile(false);
            setMessage({ error: false, text: '社員情報を保存しました' });
            void onProfileSaved(profile);
          }}
        />
      )}
      {changingPassword && (
        <PasswordForm
          member={member}
          onCancel={() => setChangingPassword(false)}
          onDone={(password) => {
            setChangingPassword(false);
            setMessage({
              error: false,
              text: `パスワードを「${password}」に変えました。新しいパスワードを本人に伝え、`
                + 'ログインしたら設定画面でパスワードを変えるよう伝えてください。',
            });
          }}
        />
      )}
      <MessageLine message={message} />
    </li>
  );
}

/** 管理者用: 社員のアカウントを作り、役割を設定する */
export default function MembersTab({ onMyRoleChange }: { onMyRoleChange: (role: MemberRole) => void }) {
  const cloud = useCloudState();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [employeeId, setEmployeeId] = useState('');
  const [lastName, setLastName] = useState('');
  const [firstName, setFirstName] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [hireDate, setHireDate] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState(() => generatePassword());
  const [role, setRole] = useState<MemberRole>('member');
  const [exempt, setExempt] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createMessage, setCreateMessage] = useState<Message>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await listMembers();
      setMembers(list);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    listMembers().then(
      (list) => { if (alive) setMembers(list); },
      (e) => { if (alive) setLoadError(errorText(e)); },
    );
    return () => { alive = false; };
  }, []);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!lastName.trim() || !firstName.trim()) {
      setCreateMessage({ error: true, text: '苗字と名前を入力してください' });
      return;
    }
    const dateError = checkProfileDates(birthDate, hireDate);
    if (dateError) {
      setCreateMessage({ error: true, text: dateError });
      return;
    }
    const addr = email.trim();
    const fullName = joinFullName(lastName, firstName);
    setCreating(true);
    setCreateMessage(null);
    try {
      const userId = await createAccount(addr, password, { employeeId, lastName, firstName, birthDate, hireDate });
      let text = `${fullName}さん（${addr}）のアカウントを作りました。メールアドレスと初期パスワード「${password}」を本人に伝え、`
        + 'ログインしたら設定画面でパスワードを変えるよう伝えてください。';
      let error = false;
      if (role !== 'member') {
        try {
          await saveRole(userId, role);
        } catch (err) {
          text += `\nただし、役割を設定できませんでした（${errorText(err)}）。下の一覧で設定し直してください。`;
          error = true;
        }
      }
      if (exempt) {
        try {
          await setSubmissionExempt(userId, true);
        } catch (err) {
          text += `\nただし、提出不要にできませんでした（${errorText(err)}）。下の一覧で設定し直してください。`;
          error = true;
        }
      }
      setCreateMessage({ error, text });
      setEmployeeId('');
      setLastName('');
      setFirstName('');
      setBirthDate('');
      setHireDate('');
      setEmail('');
      setPassword(generatePassword());
      setRole('member');
      setExempt(false);
      await refresh();
    } catch (err) {
      setCreateMessage({ error: true, text: errorText(err) });
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="members-tab">
      <h2>ユーザー管理</h2>
      <p className="hint">
        社員のアカウントを作り、社員情報（社員番号・氏名・生年月日・入社日）・役割の設定やパスワードの変更をします。この画面は管理者だけが使えます。
      </p>
      <ul className="member-roles">
        <li><strong>一般</strong>：自分のデータだけを見られます</li>
        <li><strong>リーダー</strong>：全員の書類を確認・修正できます（修正は提出前でもできます）</li>
        <li><strong>管理者</strong>：全員の書類を確認・修正でき（修正は提出前でもできます）、この画面でアカウントの作成・役割の設定・パスワードの変更ができます</li>
      </ul>
      <p className="hint">
        管理だけで書類を出さない人は「提出不要」にすると、「メンバーの提出」の一覧（対応待ちの書類がないとき）と、まとめてダウンロードの初めの選択から外れます。
        役割とは別の設定で、ログインや見られる範囲は変わりません。
      </p>

      <h3>アカウントを作る</h3>
      <p className="hint">
        確認メールは送りません。作ったら、メールアドレスと初期パスワードを本人に伝えてください。
        社員番号・苗字・名前は勤務表・交通費・作業報告書・申請書・スキル表に印字され、印鑑も苗字から作られます。
        生年月日・入社日からは、スキル表の年齢・勤務年数を自動で出します（あとからでも入れられます）。
        本人は変えられないため、あとから変えるときは下の一覧の「社員情報を変更」で変えてください。
      </p>
      <form onSubmit={handleCreate}>
        <div className="form-row">
          <label htmlFor="member-employee-id">社員番号</label>
          <input
            id="member-employee-id"
            type="text"
            maxLength={20}
            autoComplete="off"
            spellCheck={false}
            value={employeeId}
            onChange={(e) => setEmployeeId(e.target.value)}
            placeholder="例: SS00"
          />
        </div>
        <div className="form-row">
          <label htmlFor="member-last-name">苗字</label>
          <input
            id="member-last-name"
            type="text"
            required
            maxLength={20}
            autoComplete="off"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            placeholder="例: 佐藤"
          />
        </div>
        <div className="form-row">
          <label htmlFor="member-first-name">名前</label>
          <input
            id="member-first-name"
            type="text"
            required
            maxLength={20}
            autoComplete="off"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            placeholder="例: 太郎"
          />
        </div>
        <DateFields
          idPrefix="member-new"
          birthDate={birthDate}
          hireDate={hireDate}
          onBirthDate={setBirthDate}
          onHireDate={setHireDate}
        />
        <div className="form-row">
          <label htmlFor="member-email">メールアドレス</label>
          <input
            id="member-email"
            type="email"
            required
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="例: taro@example.com"
          />
        </div>
        <div className="form-row">
          <label htmlFor="member-password">初期パスワード</label>
          <div className="member-password">
            <input
              id="member-password"
              type="text"
              required
              minLength={6}
              autoComplete="off"
              spellCheck={false}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPassword(generatePassword())}>
              作り直す
            </button>
          </div>
        </div>
        <div className="form-row">
          <label htmlFor="member-role">役割</label>
          <select id="member-role" value={role} onChange={(e) => setRole(e.target.value as MemberRole)}>
            {ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
          </select>
        </div>
        <div className="form-row">
          <label className="member-exempt">
            <input type="checkbox" checked={exempt} onChange={(e) => setExempt(e.target.checked)} />
            提出不要（管理だけで書類を出さない）
          </label>
        </div>
        <MessageLine message={createMessage} />
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={creating}>
            {creating ? '作成中…' : 'アカウントを作る'}
          </button>
        </div>
      </form>

      <h3>メンバー</h3>
      <p className="hint">
        社員番号・氏名・生年月日・入社日は「社員情報を変更」で変えます（自分の分もここで変えます）。
        パスワードを忘れた人がいたら「パスワードを変更」で新しいパスワードを決め、本人に伝えてください。
        自分のパスワードは設定画面で変えます。
      </p>
      {loadError && (
        <div className="cloud-message cloud-message-error" role="alert">
          メンバーの一覧を読み込めませんでした（{loadError}）
          <div className="cloud-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { void refresh(); }}>やり直す</button>
          </div>
        </div>
      )}
      {!members && !loadError && <p className="hint">読み込んでいます…</p>}
      {members && (
        <ul className="member-list">
          {members.map((m) => {
            const isYou = !!cloud.email && m.email === cloud.email.toLowerCase();
            return (
              <MemberCard
                key={m.userId}
                member={m}
                isYou={isYou}
                onSaved={async (role, roleChanged) => {
                  // 自分を管理者から外したときは、この画面を閉じる
                  if (isYou && roleChanged && role !== 'admin') onMyRoleChange(role);
                  else await refresh();
                }}
                onProfileSaved={async (profile) => {
                  // 自分の社員情報を変えたときは、画面上部の表示や書類に使う内容もすぐ変える
                  if (isYou) applyOwnProfile(profile);
                  await refresh();
                }}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}
