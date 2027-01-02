import * as webpush from 'web-push';
import { logger } from './logger.js';

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY?.trim();
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY?.trim();
const rawContact = process.env.VAPID_CONTACT_EMAIL?.trim();
const VAPID_CONTACT_EMAIL = rawContact
  ? (rawContact.startsWith('mailto:') || rawContact.startsWith('https://') ? rawContact : `mailto:${rawContact}`)
  : 'mailto:admin@sipwise.local';

let isConfigured = false;

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_CONTACT_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    isConfigured = true;
    logger.info({ subject: VAPID_CONTACT_EMAIL }, 'VAPID keys loaded — push notifications enabled');
  } catch (err) {
    logger.error({ err }, 'Invalid VAPID configuration — push notifications disabled');
  }
} else {
  logger.warn('VAPID keys not set — push notifications disabled');
}

export const vapidConfigured = isConfigured;
export { webpush };
