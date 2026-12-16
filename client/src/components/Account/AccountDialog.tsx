import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { accountApi, authApi, errorMessage, setToken } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import Icon from '../Icon/Icon';
import layout from '../Layout/Layout.module.css';
import PushAlertsSection from './PushAlertsSection';
import CloudPlanSection from './CloudPlanSection';
import styles from './AccountDialog.module.css';

// Signing out other devices, downloading your data, deleting your account.
const AccountDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'signout' | 'export' | 'delete' | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [password, setPassword] = useState('');
  // Others in the household keep its recipes; the last one out takes them along.
  const [othersInHousehold, setOthersInHousehold] = useState<number | null>(null);

  useEffect(() => {
    authApi.householdMembers()
      .then((r) => setOthersInHousehold(r.data.filter((m) => m.id !== user?.id).length))
      .catch(() => setOthersInHousehold(null));
  }, [user?.id]);

  const run = async (kind: 'signout' | 'export', action: () => Promise<string>) => {
    setError('');
    setMessage('');
    setBusy(kind);
    try {
      setMessage(await action());
    } catch (err) {
      setError(errorMessage(err, 'Something went wrong. Please try again.'));
    } finally {
      setBusy(null);
    }
  };

  const signOutOthers = () => run('signout', async () => {
    const response = await authApi.signOutOthers();
    setToken(response.data.token);
    return 'Signed out everywhere else. This device stays signed in.';
  });

  const downloadData = () => run('export', async () => {
    const response = await accountApi.exportData();
    const url = URL.createObjectURL(response.data);
    const a = document.createElement('a');
    a.href = url;
    a.download = `simmer-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return 'Your data is downloading.';
  });

  const deleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy('delete');
    try {
      await accountApi.deleteAccount(password);
      logout();
      navigate('/login', { replace: true });
    } catch (err) {
      setError(errorMessage(err, 'Failed to delete your account'));
      setBusy(null);
    }
  };

  return (
    <div className={layout.modal} onClick={onClose}>
      <div className={layout.modalContent} onClick={(e) => e.stopPropagation()}>
        <h2>Your data &amp; devices</h2>

        <CloudPlanSection />
        <PushAlertsSection />

        <section className={styles.section}>
          <h3>Signed-in devices</h3>
          <p className={layout.passwordHint}>
            Lost a phone, or used a shared computer? Sign out everywhere except here.
          </p>
          <button className="btn btn-secondary" onClick={signOutOthers} disabled={busy !== null}>
            <Icon name="logout" size={16} /> {busy === 'signout' ? 'Signing out…' : 'Sign out other devices'}
          </button>
        </section>

        <section className={styles.section}>
          <h3>Download your data</h3>
          <p className={layout.passwordHint}>
            Every recipe, meal plan, pantry and grocery list in your household, as one file.
          </p>
          <div className={styles.dataActions}>
            <button className="btn btn-secondary" onClick={downloadData} disabled={busy !== null}>
              <Icon name="download" size={16} /> {busy === 'export' ? 'Preparing…' : 'Download'}
            </button>
            <button
              type="button"
              className={styles.migrateLink}
              onClick={() => {
                onClose();
                navigate('/import#migrate');
              }}
              disabled={busy !== null}
            >
              <Icon name="upload" size={15} /> Import from Paprika, Mealie, or Tandoor
            </button>
          </div>
        </section>

        <section className={styles.section}>
          <h3>Delete account</h3>
          {!confirmingDelete ? (
            <button className={`btn btn-secondary ${styles.danger}`} onClick={() => { setConfirmingDelete(true); setError(''); }}>
              <Icon name="trash" size={16} /> Delete my account…
            </button>
          ) : (
            <form onSubmit={deleteAccount} className={layout.passwordForm}>
              <p className={styles.warning}>
                {othersInHousehold === null
                  ? 'This deletes your account. If nobody else is in your household, all its recipes and lists are deleted too.'
                  : othersInHousehold > 0
                    ? `This deletes your account. Your household's recipes and lists stay for the ${othersInHousehold} other ${othersInHousehold === 1 ? 'person' : 'people'} in it.`
                    : "You're the only one in your household, so every recipe, plan, pantry item and list is deleted too. Download your data first if you want a copy."}
                {' '}This can't be undone.
              </p>
              <input
                type="password"
                placeholder="Your password, to confirm"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
              <div className={layout.modalActions}>
                <button type="submit" className={`btn btn-primary ${styles.dangerSolid}`} disabled={busy !== null}>
                  {busy === 'delete' ? 'Deleting…' : 'Delete forever'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setConfirmingDelete(false)}>
                  Keep my account
                </button>
              </div>
            </form>
          )}
        </section>

        {message && <div className={layout.passwordSuccess} role="status">{message}</div>}
        {error && <div className={layout.passwordError} role="alert">{error}</div>}

        <div className={layout.modalActions}>
          <button className="btn btn-ghost" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
};

export default AccountDialog;
