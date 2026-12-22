import { nativePlugin } from '../../shared/native';
import { api } from './api';

/**
 * The Family Android app's location sharing (mobile/android/app/src/location/…/LocationPlugin.java). Undefined in a
 * browser or the PWA, which only show the map. The tracking itself is all native: this page only sets it up.
 */
export const locationPlugin = nativePlugin('Location') as
  | {
      status(): Promise<PhoneStatus>;
      enable(o: { url: string; token: string }): Promise<PhoneStatus>;
      disable(): Promise<PhoneStatus>;
      setPaused(o: { paused: boolean }): Promise<PhoneStatus>;
      requestLocation(): Promise<PhoneStatus>;
      requestBackground(): Promise<PhoneStatus>;
      requestActivity(): Promise<PhoneStatus>;
      openBatterySettings(): Promise<void>;
      openAppSettings(): Promise<void>;
      sendNow(): Promise<PhoneStatus>;
    }
  | undefined;

export interface DayStats {
  date: string;
  fixes: number;
  uploads: number;
  failedUploads: number;
  heartbeats: number;
  pushes: number;
  transitions: number;
  movingMinutes: number;
  /** Battery percent when the day's first count was made. */
  batteryAtStart: number | null;
}

export interface PhoneStatus {
  /** Has the server's address and a phone token: it reports. */
  on: boolean;
  /** The server said sharing is paused; it doesn't track until resumed. */
  paused: boolean;
  /** Tracking mode: on the move (location updates) or still (none, waiting to move). */
  moving: boolean;
  /** 'precise', 'approximate' or 'none'. */
  location: 'precise' | 'approximate' | 'none';
  /** "Allow all the time". */
  background: boolean;
  /** Physical activity (moving/still detection). */
  activity: boolean;
  /** Battery use set to Unrestricted (not optimised). */
  batteryUnrestricted: boolean;
  /** Has a push token, so it can be asked for a fresh fix. */
  push: boolean;
  lastFix: { at: number; accuracy: number } | null;
  lastUpload: { at: number; result: string } | null;
  stats: DayStats[];
}

/** Where the phone reports: this site. */
export const reportUrl = () => new URL('/api/location/report', location.origin).href;
const SENT_TO_KEY = 'locationReportUrl';

/** Gives this phone a new token for this person and starts sharing from it. */
export async function shareFromThisPhone() {
  const { secret } = await api.newPhone();
  const status = await locationPlugin!.enable({ url: reportUrl(), token: secret });
  localStorage.setItem(SENT_TO_KEY, reportUrl());
  return status;
}

/**
 * When the app opens: if this phone shares but was set up from another address (the site moved), give it a new
 * token and this address. The token can't be read back. Once per site.
 */
export async function keepReportAddress() {
  if (!locationPlugin || localStorage.getItem(SENT_TO_KEY) === reportUrl()) return;
  try {
    if ((await locationPlugin.status()).on) await shareFromThisPhone();
    localStorage.setItem(SENT_TO_KEY, reportUrl());
  } catch {
    // Next time.
  }
}
