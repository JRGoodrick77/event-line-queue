import { ALLOW_TEST_CLOCK } from './config.js';

/**
 * The event clock. In real mode it is just Date.now(). In test mode it is a movable, optionally
 * fast-forwarding clock stored in SQLite so it survives restarts. Everything schedule-related
 * (6:00 gate, 6:20 alerts, 9:30 end, timers) reads this clock and nothing else.
 */
export const SPEEDS = [0, 1, 5, 10, 30, 60];

export class Clock {
  constructor(store, allowTest = ALLOW_TEST_CLOCK) {
    this.store = store;
    this.allowTest = allowTest;
  }
  state() { return this.store.get('clock', { mode: 'real' }); }
  isTest() { return this.state().mode === 'test'; }
  speed() { const s = this.state(); return s.mode === 'test' ? s.speed : 1; }
  now() {
    const s = this.state();
    if (s.mode !== 'test') return Date.now();
    return Math.round(s.anchorEvent + (Date.now() - s.anchorReal) * s.speed);
  }
  setTest(eventMs, speed) {
    if (!this.allowTest) throw Object.assign(new Error('Test clock is turned off on this server.'), { code: 'test_off', status: 403 });
    if (!SPEEDS.includes(speed)) throw Object.assign(new Error('Bad speed.'), { code: 'bad_speed', status: 400 });
    if (!Number.isFinite(eventMs)) throw Object.assign(new Error('Bad time.'), { code: 'bad_time', status: 400 });
    this.store.set('clock', { mode: 'test', anchorReal: Date.now(), anchorEvent: Math.round(eventMs), speed });
  }
  setSpeed(speed) { this.setTest(this.now(), speed); }
  setReal() { this.store.set('clock', null); }
}
