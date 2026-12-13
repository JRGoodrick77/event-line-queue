import { zonedToEpoch, TZ } from './util.js';

export { TZ };

export const EVENT_DATE = process.env.EVENT_DATE || '2026-10-24';
const [Y, M, D] = EVENT_DATE.split('-').map(Number);
const at = (h, m) => zonedToEpoch(Y, M, D, h, m, TZ);

export const SCHEDULE = {
  openAt: at(18, 0), // signups open
  autoAlertAt: at(18, 20), // guest #1 "Head up now", #2 "On deck"
  firstSessionAt: at(18, 30), // reader taps Next
  endAt: at(21, 30), // end of main list
  extEndAt: at(22, 30), // one-time extension; nothing beyond this
};

export const DEFAULT_AVG_MIN = 9; // 7-minute session + 2-minute changeover
export const WAITLIST_MINUTES = 60;

export const PORT = Number(process.env.PORT || 3000);
export const DATA_DIR = process.env.DATA_DIR || './data';
export const ALLOW_TEST_CLOCK = process.env.ALLOW_TEST_CLOCK === '1';
export const TRUST_PROXY = process.env.TRUST_PROXY === '1';
export const PER_IP_SIGNUPS_PER_HOUR = Number(process.env.PER_IP_SIGNUPS_PER_HOUR || 100);
export const PER_IP_SIGNUPS_PER_MINUTE = Number(process.env.PER_IP_SIGNUPS_PER_MINUTE || 40);
export const AUTO_DELETE_MS = 24 * 3600 * 1000;
