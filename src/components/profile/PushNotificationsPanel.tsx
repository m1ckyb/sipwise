import { useState, useEffect, useRef } from 'react';
import { useAppContext } from '../../context/AppContext';
import { supabase } from '../../utils/supabase';
import { isLocalMode } from '../../utils/mode';
import { apiGet } from '../../utils/api';
import {
  isPushSupported,
  requestNotificationPermission,
  subscribeUserToPush,
  unsubscribeUserFromPush,
  triggerLocalTestNotification,
} from '../../utils/notifications';

function maskEndpoint(raw: string | null): string {
  if (!raw) return 'Loading...';
  try {
    const u = new URL(raw);
    const tail = raw.slice(-8);
    return `${u.origin}/…${tail}`;
  } catch {
    return 'Configured';
  }
}

function PushNotificationsPanel() {
  const { user, showToast } = useAppContext();
  const [isOpen, setIsOpen] = useState(false);
  const [pushSupported, setPushSupported] = useState(false);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission>('default');
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [subscriptionEndpoint, setSubscriptionEndpoint] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<'synced' | 'local' | 'error' | null>(null);
  const [testNotificationTimer, setTestNotificationTimer] = useState<number | null>(null);
  const [timerSecondsLeft, setTimerSecondsLeft] = useState(0);

  const countdownIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cancelScheduledNotificationRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      if (countdownIntervalRef.current) clearInterval(countdownIntervalRef.current);
      cancelScheduledNotificationRef.current?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const checkSupportAndState = async () => {
      const supported = isPushSupported();
      if (cancelled) return;
      setPushSupported(supported);

      if (supported) {
        setNotificationPermission(Notification.permission);

        try {
          const registration = await navigator.serviceWorker.ready;
          const sub = await registration.pushManager.getSubscription();
          if (cancelled) return;

          setIsSubscribed(!!sub);
          if (sub) {
            setSubscriptionEndpoint(sub.endpoint);
            if (user) {
              let found = false;
              if (isLocalMode) {
                try {
                  const data = await apiGet<{ synced: boolean }>(
                    `/api/v1/push-subscriptions/check?endpoint=${encodeURIComponent(sub.endpoint)}`,
                  );
                  found = data.synced;
                } catch {
                  found = false;
                }
              } else {
                const { data, error } = await supabase
                  .from('push_subscriptions')
                  .select('endpoint')
                  .eq('endpoint', sub.endpoint)
                  .maybeSingle();
                found = !!data && !error;
              }
              if (!cancelled) setSyncStatus(found ? 'synced' : 'local');
            } else {
              setSyncStatus('local');
            }
          }
        } catch (err) {
          console.error('Error checking push subscription state:', err);
        }
      }
    };

    void checkSupportAndState();
    return () => {
      cancelled = true;
    };
  }, [user]);

  const handleToggleNotifications = async () => {
    try {
      if (isSubscribed) {
        const success = await unsubscribeUserFromPush();
        if (success) {
          setIsSubscribed(false);
          setSubscriptionEndpoint(null);
          setSyncStatus(null);
          showToast('Successfully unsubscribed from push notifications.', 'success');
        } else {
          showToast('Failed to unsubscribe from push notifications. Please try again.', 'error');
        }
      } else {
        const perm = await requestNotificationPermission();
        setNotificationPermission(perm);
        if (perm === 'granted') {
          const result = await subscribeUserToPush();
          if (result) {
            setIsSubscribed(true);
            setSubscriptionEndpoint(result.subscription.endpoint);
            setSyncStatus(result.synced ? 'synced' : 'local');
            showToast('Successfully subscribed to push notifications!', 'success');
          } else {
            showToast('Failed to subscribe to push notifications. Please try again.', 'error');
          }
        } else {
          showToast('Notification permission denied. Please enable notifications in your browser settings.', 'error');
        }
      }
    } catch (err: unknown) {
      console.error('Notification toggle error:', err);
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Something went wrong with push notifications: ${msg}`, 'error');
    }
  };

  const handleSendTestNotification = async (delay: number) => {
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
    try {
      if (delay > 0) {
        const cancelFn = await triggerLocalTestNotification(delay);
        cancelScheduledNotificationRef.current = cancelFn ?? null;
        setTimerSecondsLeft(delay);
        setTestNotificationTimer(delay);
        countdownIntervalRef.current = setInterval(() => {
          setTimerSecondsLeft((prev) => {
            if (prev <= 1) {
              if (countdownIntervalRef.current) {
                clearInterval(countdownIntervalRef.current);
                countdownIntervalRef.current = null;
              }
              setTestNotificationTimer(null);
              return 0;
            }
            return prev - 1;
          });
        }, 1000);

        showToast(`Test notification scheduled in ${delay} seconds. Make sure to minimize the app.`, 'info');
      } else {
        await triggerLocalTestNotification(0);
      }
    } catch (err) {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
        countdownIntervalRef.current = null;
      }
      setTestNotificationTimer(null);
      setTimerSecondsLeft(0);
      console.error('Test notification error:', err);
      showToast('Failed to send test notification. Please check that notifications are enabled.', 'error');
    }
  };

  return (
    <div className={`form-section ${isOpen ? 'open' : 'collapsed'}`}>
      <button
        type="button"
        className="section-title-btn"
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
      >
        <div className="section-title">
          <span>🔔</span> Push Notifications
        </div>
        <span className="chevron">▶</span>
      </button>
      <div className="section-content-wrapper">
        <div className="section-content">
          <div className="section-content-inner">
            {!pushSupported ? (
              <div className="notifications-alert error-box">
                <strong>Push Notifications are not supported in this browser.</strong>
                <p className="help-text">
                  On iOS, you must first add this app to your Home Screen to enable Push Notifications.
                </p>
              </div>
            ) : (
              <div className="notifications-container">
                <div className="notification-status-row">
                  <div className="status-info">
                    <span className="label">Status</span>
                    <strong>
                      {notificationPermission === 'denied'
                        ? '🚫 Blocked (Permission Denied)'
                        : isSubscribed
                          ? '✅ Enabled'
                          : '💤 Disabled'}
                    </strong>
                    {isSubscribed && syncStatus && (
                      <span className={`sync-badge ${syncStatus}`}>
                        {syncStatus === 'synced' ? (isLocalMode ? '🖥️ Synced to Server' : '☁️ Synced to Cloud') : '💻 Local Only'}
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    className={`btn ${isSubscribed ? 'btn-outline' : 'btn-primary'}`}
                    onClick={handleToggleNotifications}
                    disabled={notificationPermission === 'denied'}
                    style={isSubscribed ? { borderColor: 'var(--error)', color: 'var(--error)', flex: 'none' } : { flex: 'none' }}
                  >
                    {isSubscribed ? 'Disable' : 'Enable'}
                  </button>
                </div>

                {notificationPermission === 'denied' && (
                  <p className="help-text error-text" style={{ marginTop: '8px' }}>
                    Please reset notification permissions in your browser settings to enable notifications.
                  </p>
                )}

                {isSubscribed && (
                  <div className="notification-details">
                    <div className="details-group">
                      <span className="label">Device Subscription Endpoint</span>
                      <code className="endpoint-box">{maskEndpoint(subscriptionEndpoint)}</code>
                    </div>

                    <div className="test-notification-section">
                      <span className="label">Test Notification</span>
                      <p className="help-text">Verify notifications work. Click the delayed option and minimize the app or lock your screen.</p>
                      <div className="test-buttons">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => handleSendTestNotification(0)}
                          disabled={testNotificationTimer !== null}
                        >
                          Send Now
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          onClick={() => handleSendTestNotification(5)}
                          disabled={testNotificationTimer !== null}
                        >
                          {testNotificationTimer !== null
                            ? `Sending in ${timerSecondsLeft}s...`
                            : 'Send in 5 Seconds'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default PushNotificationsPanel;
