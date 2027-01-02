import { supabase } from './supabase';
import { isLocalMode } from './mode';
import { apiPost, apiDelete } from './api';

const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY;
if (!VAPID_PUBLIC_KEY) {
  console.warn(
    '[SipWise] VITE_VAPID_PUBLIC_KEY is not set. Push notifications will not work. ' +
    'Add it to your .env file or GitHub Actions secrets.',
  );
}

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding)
    .replace(/-/g, '+')
    .replace(/_/g, '/');

  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);

  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function isPushSupported(): boolean {
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'showNotification' in ServiceWorkerRegistration.prototype
  );
}

export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!isPushSupported()) {
    throw new Error('Notifications are not supported in this browser.');
  }
  return await Notification.requestPermission();
}

export async function subscribeUserToPush(): Promise<{ subscription: PushSubscription; synced: boolean } | null> {
  if (!isPushSupported()) return null;

  if (!VAPID_PUBLIC_KEY) {
    throw new Error('Push notifications are not configured. VAPID key is missing.');
  }

  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();

  if (!subscription) {
    const convertedKey = urlBase64ToUint8Array(VAPID_PUBLIC_KEY);
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: convertedKey,
    });
  }

  const synced = await syncSubscriptionToSupabase(subscription);
  return { subscription, synced };
}

export async function unsubscribeUserFromPush(): Promise<boolean> {
  if (!isPushSupported()) return false;

  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();

  if (subscription) {
    await deleteSubscriptionFromSupabase(subscription.endpoint);
    return await subscription.unsubscribe();
  }

  return false;
}

export async function syncSubscriptionToSupabase(subscription: PushSubscription): Promise<boolean> {
  try {
    if (isLocalMode) {
      await apiPost('/api/v1/push-subscriptions', {
        endpoint: subscription.endpoint,
        subscription: subscription.toJSON(),
      });
      return true;
    }

    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id || null;

    const { error } = await supabase
      .from('push_subscriptions')
      .upsert(
        {
          endpoint: subscription.endpoint,
          user_id: userId,
          subscription: subscription.toJSON(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'endpoint' },
      );

    if (error) {
      console.warn('Could not sync push subscription to Supabase cloud:', error.message);
      return false;
    }

    return true;
  } catch (err) {
    console.error('Error syncing push subscription:', err);
    return false;
  }
}

export async function deleteSubscriptionFromSupabase(endpoint: string): Promise<boolean> {
  try {
    if (isLocalMode) {
      await apiDelete(`/api/v1/push-subscriptions?endpoint=${encodeURIComponent(endpoint)}`);
      return true;
    }

    const { error } = await supabase
      .from('push_subscriptions')
      .delete()
      .eq('endpoint', endpoint);

    if (error) {
      console.warn('Could not delete push subscription from Supabase:', error.message);
      return false;
    }

    return true;
  } catch (err) {
    console.error('Error deleting push subscription:', err);
    return false;
  }
}

export async function triggerLocalTestNotification(delaySeconds = 0): Promise<(() => void) | undefined> {
  if (!isPushSupported()) {
    throw new Error('Notifications are not supported in this browser.');
  }

  if (Notification.permission !== 'granted') {
    throw new Error('Notification permission has not been granted.');
  }

  const trigger = async () => {
    const registration = await navigator.serviceWorker.ready;
    await registration.showNotification('SipWise Test', {
      body: 'This is a test notification from your service worker!',
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      vibrate: [100, 50, 100],
      data: { url: window.location.origin + '/' },
    } as NotificationOptions);
  };

  if (delaySeconds > 0) {
    const timer = setTimeout(() => {
      trigger().catch((err) => console.error('Failed to trigger test notification:', err));
    }, delaySeconds * 1000);
    return () => clearTimeout(timer);
  } else {
    await trigger();
    return undefined;
  }
}
