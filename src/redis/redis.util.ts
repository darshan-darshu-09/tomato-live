export function parseRedisUrl(urlStr: string): {
  host: string;
  port: number;
  password?: string;
  username?: string;
  tls?: Record<string, never>;
} {
  const parsed = new URL(urlStr);
  const config: any = {
    host: parsed.hostname || 'localhost',
    port: parsed.port ? parseInt(parsed.port, 10) : 6379,
  };
  if (parsed.password) config.password = decodeURIComponent(parsed.password);
  if (parsed.username && parsed.username !== 'default') {
    config.username = decodeURIComponent(parsed.username);
  }
  if (parsed.protocol === 'rediss:') {
    config.tls = {};
  }
  return config;
}