import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import { HttpError } from './store.js';

// Cloudflare Access (Zero Trust) signs people in. It guards /login and /oauth/authorize (README, Deploy). Signing in sets
// the CF_Authorization cookie: a token, signed by our team, that says which email it is. It is checked here against the
// team's public keys, so nothing depends on Access sitting in front of a path. It lasts a month at most, so /login swaps it
// for a session of our own (signIn.ts), which is what every other request goes by.

export interface AccessIdentity {
  email: string;
  /** When Access made the token (epoch ms, whole seconds). */
  issuedAt: number;
}

export type VerifyAccess = (jwt: string) => Promise<AccessIdentity | null>;

/** `team` is the Zero Trust team name, `aud` the Access application's audience tag. Without both, nobody gets in. */
export function accessVerifier(team: string | undefined, aud: string | undefined): VerifyAccess {
  if (!team || !aud) return async () => null;
  const issuer = `https://${team}.cloudflareaccess.com`;
  const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (jwt) => {
    try {
      const { payload } = await jwtVerify(jwt, keys, { issuer, audience: aud, algorithms: ['RS256'], requiredClaims: ['exp', 'iat'] });
      if (typeof payload.email !== 'string' || !payload.email) return null; // e.g. a service token
      return { email: payload.email.toLowerCase(), issuedAt: payload.iat! * 1000 };
    } catch (err) {
      // A bad, foreign or expired token means signed out. Not being able to fetch the keys doesn't.
      const bad = err instanceof errors.JOSEError && !['ERR_JOSE_GENERIC', 'ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID'].includes(err.code);
      if (bad) return null;
      console.error('Access keys unavailable', err);
      throw new HttpError(503, 'Sign-in check unavailable, try again');
    }
  };
}
