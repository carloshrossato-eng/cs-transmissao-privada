import { createHmac } from 'node:crypto';
import type { IceServer } from '@cs/protocol';

export type TurnConfig =
  | { mode: 'off' }
  | { mode: 'static'; urls: string[]; username: string; credential: string }
  | { mode: 'hmac'; urls: string[]; secret: string };

/**
 * Monta a lista de ICE servers. No modo HMAC gera credenciais efêmeras
 * compatíveis com `use-auth-secret` do coturn (TURN REST API).
 */
export function createTurnCredentials(
  stunUrls: string[],
  turn: TurnConfig,
  label: string,
  ttlSeconds: number,
  nowMs = Date.now(),
): IceServer[] {
  const servers: IceServer[] = [];
  if (stunUrls.length) servers.push({ urls: stunUrls });
  if (turn.mode === 'static' && turn.urls.length) {
    servers.push({ urls: turn.urls, username: turn.username, credential: turn.credential });
  } else if (turn.mode === 'hmac' && turn.urls.length) {
    const expires = Math.floor(nowMs / 1000) + ttlSeconds;
    const username = `${expires}:${label}`;
    const credential = createHmac('sha1', turn.secret).update(username).digest('base64');
    servers.push({ urls: turn.urls, username, credential });
  }
  return servers;
}
