import { useRef, useState, useEffect, type ChangeEvent } from 'react';
import { useAppContext } from '../../context/AppContext';
import { supabase } from '../../utils/supabase';
import { isLocalMode } from '../../utils/mode';
import { apiGet } from '../../utils/api';
import { sanitizeRestorePayload, type SanitizedRestorePayload } from '../../utils/sanitize';
import ConfirmModal from '../ConfirmModal';

function downloadJsonFile(payload: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function DataManagerPanel() {
  const { profile, drinks, presets, importData, user, showToast } = useAppContext();
  const [isOpen, setIsOpen] = useState(false);
  const restoreFileInputRef = useRef<HTMLInputElement>(null);

  const [confirmModal, setConfirmModal] = useState<{
    open: boolean;
    title: string;
    message: string;
    onConfirm: () => void;
  }>({ open: false, title: '', message: '', onConfirm: () => {} });

  const [pickSourceModal, setPickSourceModal] = useState(false);

  useEffect(() => {
    if (!pickSourceModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickSourceModal(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [pickSourceModal]);

  const showConfirm = (title: string, message: string, onConfirm: () => void) => {
    setConfirmModal({ open: true, title, message, onConfirm });
  };
  const closeConfirm = () => setConfirmModal((prev) => ({ ...prev, open: false }));

  const fetchRemoteData = async (): Promise<unknown> => {
    if (!user) return null;
    if (isLocalMode) {
      return await apiGet('/api/v1/data');
    }
    const { data: cloudData, error } = await supabase
      .from('user_data')
      .select('*')
      .eq('id', user.id)
      .maybeSingle();
    if (error) throw error;
    return cloudData;
  };

  const handleExport = () => {
    const data = {
      profile,
      drinks,
      presets,
      exportDate: new Date().toISOString(),
      version: '1.0',
    };
    downloadJsonFile(data, `sipwise-backup-${new Date().toISOString().split('T')[0]}.json`);
    showToast('Data exported successfully!', 'success');
  };

  const handleBackupFromCloud = async () => {
    if (!user) {
      showToast('Sign in on the Profile page to access your data.', 'error');
      return;
    }
    showToast('Downloading backup...', 'info');
    try {
      const raw = await fetchRemoteData();
      const sanitized = sanitizeRestorePayload(raw);

      if (!sanitized) {
        showToast('No data found for your account.', 'error');
        return;
      }

      const backup = {
        ...sanitized,
        exportDate: new Date().toISOString(),
        version: '1.0',
        source: isLocalMode ? 'server' : 'cloud',
      };

      downloadJsonFile(
        backup,
        `sipwise-${isLocalMode ? 'server' : 'cloud'}-backup-${new Date().toISOString().split('T')[0]}.json`,
      );
      showToast(`${isLocalMode ? 'Server' : 'Cloud'} backup downloaded successfully!`, 'success');
    } catch (err) {
      console.error('Backup failed:', err);
      showToast('Failed to download backup. Please try again.', 'error');
    }
  };

  const restoreData = (source: string, payload: SanitizedRestorePayload) => {
    const sourceDrinks = payload.drinks ?? [];
    const sourcePresets = payload.presets ?? [];
    const sourceProfile = payload.profile;

    const localDrinkIds = new Set(drinks.map((d) => d.id));
    const localPresetNames = new Set(presets.map((p) => (p.name || '').trim().toLowerCase()));

    const missingDrinks = sourceDrinks.filter((d) => !localDrinkIds.has(d.id));
    const missingPresets = sourcePresets.filter((p) => !localPresetNames.has((p.name || '').trim().toLowerCase()));

    if (!missingDrinks.length && !missingPresets.length && !sourceProfile) {
      showToast(`All ${source} data is already present locally.`, 'success');
      return;
    }

    const merged = {
      profile: sourceProfile,
      drinks: [...drinks, ...missingDrinks],
      presets: [...presets, ...missingPresets],
    };

    showConfirm(
      `Restore from ${source}`,
      missingDrinks.length > 0 || missingPresets.length > 0
        ? `Found ${missingDrinks.length} missing drink(s) and ${missingPresets.length} missing preset(s) in ${source}. Restore them?`
        : `${source} has profile data. Restore it?`,
      () => {
        importData(merged);
        showToast(`${source} data restored successfully!`, 'success');
      },
    );
  };

  const handleRestoreFromCloud = async () => {
    setPickSourceModal(false);
    if (!user) {
      showToast('Sign in on the Profile page to access your data.', 'error');
      return;
    }
    showToast(`Restoring from ${isLocalMode ? 'server' : 'cloud'}...`, 'info');
    try {
      const raw = await fetchRemoteData();
      const sanitized = sanitizeRestorePayload(raw);

      if (!sanitized) {
        showToast('No valid data found for your account.', 'error');
        return;
      }

      restoreData(isLocalMode ? 'server' : 'cloud', sanitized);
    } catch (err) {
      console.error('Restore failed:', err);
      showToast(`Failed to restore from ${isLocalMode ? 'server' : 'cloud'}. Please try again.`, 'error');
    }
  };

  const handleRestoreFromFileClick = () => {
    setPickSourceModal(false);
    restoreFileInputRef.current?.click();
  };

  const handleRestoreFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      showToast('Backup file is too large (max 5 MB).', 'error');
      e.target.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const content = event.target?.result as string;
        const parsed: unknown = JSON.parse(content);
        const sanitized = sanitizeRestorePayload(parsed);

        if (!sanitized) {
          showToast('Invalid backup file: data failed validation. Please use a valid SipWise export.', 'error');
          return;
        }

        restoreData('file', sanitized);
      } catch {
        showToast('Invalid backup file. Please make sure it is a valid JSON file exported from SipWise.', 'error');
      }
      e.target.value = '';
    };
    reader.readAsText(file);
  };

  return (
    <div className={`form-section ${isOpen ? 'open' : 'collapsed'}`}>
      <ConfirmModal
        isOpen={confirmModal.open}
        title={confirmModal.title}
        message={confirmModal.message}
        confirmLabel="Yes, continue"
        danger={true}
        onConfirm={() => {
          confirmModal.onConfirm();
          closeConfirm();
        }}
        onCancel={closeConfirm}
      />

      <button
        type="button"
        className="section-title-btn"
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
      >
        <div className="section-title">
          <span>💾</span> Data Management
        </div>
        <span className="chevron">▶</span>
      </button>
      <div className="section-content-wrapper">
        <div className="section-content">
          <div className="section-content-inner">
            <div className="data-buttons">
              <button type="button" className="btn btn-secondary" onClick={handleExport}>
                Export Data
              </button>
              <button type="button" className="btn btn-secondary" onClick={handleBackupFromCloud}>
                Backup from {isLocalMode ? 'Server' : 'Cloud'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setPickSourceModal(true)}>
                Restore Data
              </button>
              <input
                type="file"
                ref={restoreFileInputRef}
                style={{ display: 'none' }}
                accept=".json"
                onChange={handleRestoreFileChange}
                aria-label="Upload Backup JSON File for Restore"
              />
            </div>

            {pickSourceModal && (
              <div
                className="restore-source-overlay"
                role="dialog"
                aria-modal="true"
                aria-labelledby="restore-source-title"
                onClick={() => setPickSourceModal(false)}
              >
                <div className="restore-source-modal" onClick={(e) => e.stopPropagation()}>
                  <span id="restore-source-title" className="restore-source-title">Restore from…</span>
                  <div className="restore-source-buttons">
                    <button type="button" className="btn btn-secondary" onClick={handleRestoreFromCloud}>
                      ☁️ {isLocalMode ? 'Server' : 'Cloud'}
                    </button>
                    <button type="button" className="btn btn-secondary" onClick={handleRestoreFromFileClick}>
                      📁 File
                    </button>
                  </div>
                  <button type="button" className="btn btn-ghost" onClick={() => setPickSourceModal(false)}>Cancel</button>
                </div>
              </div>
            )}

            <p className="help-text">
              Export your data, download a {isLocalMode ? 'server' : 'cloud'} backup, or restore missing entries from the{' '}
              {isLocalMode ? 'server' : 'cloud'} or a file.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

export default DataManagerPanel;
