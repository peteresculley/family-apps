import { importPKCS8, SignJWT } from 'jose';

// Firebase Cloud Messaging (HTTP v1): wakes a phone of the Family app, for now only to ask it for a fresh location.
// The pushes carry only a `type`, never a location. Sent with a Google service account (the FCM_SERVICE_ACCOUNT
// secret, the JSON file Firebase gives), whose access token is made from a signed JWT and kept in memory for its hour.

export type PushResult = 'sent' | 'gone' | 'failed';

export interface Fcm {
  /** `gone`: the phone's token is no longer valid (app uninstalled or data cleared); forget it. */
  send(token: string, data: Record<string, string>): Promise<PushResult>;
}

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/** null without the secret (local development, or before Firebase is set up): the apps then just don't push. */
export function fcmSender(json: string | undefined): Fcm | null {
  if (!json) return null;
  let account: ServiceAccount;
  try {
    account = JSON.parse(json);
  } catch {
    console.error('FCM_SERVICE_ACCOUNT is not valid JSON');
    return null;
  }
  if (!account.project_id || !account.client_email || !account.private_key) {
    console.error('FCM_SERVICE_ACCOUNT lacks project_id, client_email or private_key');
    return null;
  }
  const tokenUri = account.token_uri ?? 'https://oauth2.googleapis.com/token';
  let access: { token: string; until: number } | null = null;

  async function accessToken(): Promise<string> {
    if (access && access.until > Date.now() + 60_000) return access.token;
    const key = await importPKCS8(account.private_key, 'RS256');
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(account.client_email)
      .setAudience(tokenUri)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    const res = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    if (!res.ok) throw new Error(`Google token: HTTP ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    access = { token: body.access_token, until: Date.now() + body.expires_in * 1000 };
    return access.token;
  }

  return {
    async send(token, data) {
      try {
        const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
          // High priority so a phone in Doze wakes for it; short-lived, as an old request is no use.
          body: JSON.stringify({ message: { token, data, android: { priority: 'HIGH', ttl: '60s' } } }),
        });
        if (res.ok) return 'sent';
        if (res.status === 404) {
          const err = (await res.json().catch(() => ({}))) as { error?: { details?: { errorCode?: string }[] } };
          if (err.error?.details?.some((d) => d.errorCode === 'UNREGISTERED')) return 'gone';
        }
        if (res.status === 401) access = null;
        console.error(`FCM: HTTP ${res.status}`);
        return 'failed';
      } catch (err) {
        console.error('FCM failed', err instanceof Error ? err.message : err);
        return 'failed';
      }
    },
  };
}
