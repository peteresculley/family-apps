import path from 'node:path';

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  webDist: string | null;
  cookieSecure: boolean;
  maxUploadBytes: number;
}

export function loadConfig(): Config {
  const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
  return {
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? '0.0.0.0',
    dataDir,
    webDist: process.env.WEB_DIST
      ? path.resolve(process.env.WEB_DIST)
      : path.resolve(process.cwd(), '../web/dist'),
    // Browsers accept Secure cookies on http://localhost, so this can stay on in dev.
    cookieSecure: process.env.COOKIE_SECURE !== 'false',
    maxUploadBytes: Number(process.env.MAX_UPLOAD_MB ?? 25) * 1024 * 1024,
  };
}
