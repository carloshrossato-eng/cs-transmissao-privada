import { app, safeStorage } from 'electron';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PRESET,
  LEGACY_PRESETS,
  MAX_BITRATE_KBPS,
  MIN_BITRATE_KBPS,
  VIDEO_PRESETS,
  type PresetId,
} from '@cs/protocol';
import type { SecretsInput, Settings, SettingsView } from '../shared/api';

/** Os segredos que o app guarda (criptografados pelo Windows). */
export const SECRET_KEYS = ['namedToken', 'turnCredential', 'turnSecret'] as const;
type Secrets = Record<(typeof SECRET_KEYS)[number], string>;

const DEFAULT_SETTINGS: Settings = {
  tunnelProvider: 'cloudflare-quick',
  namedHostname: '',
  stunUrls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'],
  turnMode: 'off',
  turnUrls: [],
  turnUsername: '',
  forceRelay: false,
  gameOnly: true,
  sendMic: false,
  sendGameAudio: false,
  sendDiscordAudio: false,
  presetId: DEFAULT_PRESET,
  maxBitrateKbps: VIDEO_PRESETS[DEFAULT_PRESET].bitrateKbps,
};

const file = () => path.join(app.getPath('userData'), 'settings.json');
const secretsFile = () => path.join(app.getPath('userData'), 'secrets.bin');

let cache: Settings | null = null;
let secretsCache: Secrets | null = null;

export function loadSettings(): Settings {
  if (cache) return cache;
  try {
    const raw = JSON.parse(readFileSync(file(), 'utf8'));
    cache = sanitize({ ...DEFAULT_SETTINGS, ...raw });
  } catch {
    cache = { ...DEFAULT_SETTINGS };
  }
  return cache;
}

function sanitize(s: Settings): Settings {
  // Object.hasOwn: evita aceitar chaves herdadas como "toString"
  const saved = typeof s.presetId === 'string' && Object.hasOwn(LEGACY_PRESETS, s.presetId) ? LEGACY_PRESETS[s.presetId] : s.presetId;
  const presetId = typeof saved === 'string' && Object.hasOwn(VIDEO_PRESETS, saved) ? (saved as PresetId) : DEFAULT_PRESET;
  const urlList = (v: unknown, re: RegExp) =>
    Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === 'string')
          .map((x) => x.trim())
          .filter((x) => x.length <= 300 && re.test(x))
          .slice(0, 8)
      : [];
  const host = String(s.namedHostname ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  return {
    tunnelProvider: ['cloudflare-quick', 'cloudflare-named', 'lan'].includes(s.tunnelProvider) ? s.tunnelProvider : 'cloudflare-quick',
    namedHostname: /^[a-z0-9.-]{1,253}$/.test(host) ? host : '',
    stunUrls: urlList(s.stunUrls, /^stun:[^\s]+$/i),
    turnMode: ['off', 'static', 'hmac'].includes(s.turnMode) ? s.turnMode : 'off',
    turnUrls: urlList(s.turnUrls, /^turns?:[^\s]+$/i),
    turnUsername: String(s.turnUsername ?? '').slice(0, 256),
    forceRelay: s.forceRelay === true,
    gameOnly: s.gameOnly !== false,
    sendMic: s.sendMic === true,
    sendGameAudio: s.sendGameAudio === true,
    sendDiscordAudio: s.sendDiscordAudio === true,
    presetId,
    // A taxa segue sempre o preset (não há controle de taxa na tela): um valor salvo por uma
    // versão antiga (ex.: 6000 em 1080p30) deixava a imagem pior sem o usuário saber.
    maxBitrateKbps: Math.min(MAX_BITRATE_KBPS, Math.max(MIN_BITRATE_KBPS, VIDEO_PRESETS[presetId].bitrateKbps)),
  };
}

export function loadSecrets(): Secrets {
  if (secretsCache) return secretsCache;
  const empty: Secrets = { namedToken: '', turnCredential: '', turnSecret: '' };
  try {
    if (existsSync(secretsFile()) && safeStorage.isEncryptionAvailable()) {
      secretsCache = { ...empty, ...JSON.parse(safeStorage.decryptString(readFileSync(secretsFile()))) };
      return secretsCache!;
    }
  } catch {
    /* arquivo corrompido: ignora */
  }
  secretsCache = empty;
  return empty;
}

export function view(): SettingsView {
  const s = loadSettings();
  const sec = loadSecrets();
  return { ...s, hasNamedToken: !!sec.namedToken, hasTurnCredential: !!sec.turnCredential, hasTurnSecret: !!sec.turnSecret };
}

export function saveSettings(patch: Partial<Settings>, secrets?: SecretsInput): SettingsView {
  cache = sanitize({ ...loadSettings(), ...patch });
  writeFileSync(file(), JSON.stringify(cache, null, 2));
  if (secrets && Object.values(secrets).some((v) => v !== undefined)) {
    const cur = { ...loadSecrets() };
    for (const k of SECRET_KEYS) {
      if (secrets[k] !== undefined) cur[k] = secrets[k]!.trim();
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Criptografia do Windows indisponível para guardar segredos.');
    writeFileSync(secretsFile(), safeStorage.encryptString(JSON.stringify(cur)));
    secretsCache = cur;
  }
  return view();
}
