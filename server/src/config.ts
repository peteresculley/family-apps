import path from 'node:path';

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  /** Folder holding the built web apps, as <webRoot>/<app>/dist. null serves the API only. */
  webRoot: string | null;
  cookieSecure: boolean;
  maxUploadBytes: number;
}

export function loadConfig(): Config {
  const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
  return {
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? '0.0.0.0',
    dataDir,
    webRoot: path.resolve(process.env.WEB_ROOT ?? path.join(process.cwd(), '../web')),
    // Browsers accept Secure cookies on http://localhost, so this can stay on in dev.
    cookieSecure: process.env.COOKIE_SECURE !== 'false',
    maxUploadBytes: Number(process.env.MAX_UPLOAD_MB ?? 25) * 1024 * 1024,
  };
}
