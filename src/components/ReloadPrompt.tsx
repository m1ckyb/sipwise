import { useEffect } from 'react';
import { useRegisterSW } from 'virtual:pwa-register/react';
import logger from '../utils/logger';

function ReloadPrompt() {
  const {
    offlineReady: [offlineReady, setOfflineReady],
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegistered(r: ServiceWorkerRegistration | undefined) {
      logger.info('Service worker registered', { scope: r?.scope });
    },
    onRegisterError(error: unknown) {
      logger.warn('Service worker registration error', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const check = () => {
      navigator.serviceWorker
        .getRegistration()
        .then((r) => r?.update())
        .catch(() => {
          // Ignore offline update check errors
        });
    };
    const interval = setInterval(check, 60 * 60 * 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        navigator.serviceWorker
          .getRegistration()
          .then((r) => r?.update())
          .catch(() => {
            // Ignore offline update check errors
          });
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  const close = () => {
    setOfflineReady(false);
    setNeedRefresh(false);
  };

  if (!offlineReady && !needRefresh) return null;

  return (
    <div className="reload-prompt-container">
      <div className="reload-prompt-toast">
        <div className="reload-prompt-message">
          {offlineReady ? (
            <span>App ready to work offline</span>
          ) : (
            <span>New content available, click on reload button to update.</span>
          )}
        </div>
        <div className="reload-prompt-buttons">
          {needRefresh && (
            <button className="btn btn-primary" onClick={() => updateServiceWorker(true)}>
              Reload
            </button>
          )}
          <button className="btn btn-secondary" onClick={close}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

export default ReloadPrompt;
