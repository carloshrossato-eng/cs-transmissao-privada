import { useState } from 'react';
import { X } from 'lucide-react';
import type { SecretsInput, Settings, SettingsView, TurnMode } from '../shared/api';

interface Props {
  initial: SettingsView;
  locked: boolean;
  onClose(): void;
  onSaved(s: SettingsView): void;
}

const lines = (s: string) =>
  s
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

export function SettingsDialog({ initial, locked, onClose, onSaved }: Props) {
  const [s, setS] = useState<Settings>(initial);
  const [stun, setStun] = useState(initial.stunUrls.join('\n'));
  const [turnUrls, setTurnUrls] = useState(initial.turnUrls.join('\n'));
  const [secrets, setSecrets] = useState<SecretsInput>({});
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    try {
      const next = await window.api.saveSettings({ ...s, stunUrls: lines(stun), turnUrls: lines(turnUrls) }, secrets);
      onSaved(next);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const secretField = (key: keyof SecretsInput, label: string, has: boolean) => (
    <div className="field">
      <label className="label" htmlFor={key}>
        {label}
      </label>
      <input
        id={key}
        className="input"
        type="password"
        autoComplete="off"
        placeholder={has ? '•••••• (salvo — deixe vazio para manter)' : ''}
        value={secrets[key] ?? ''}
        onChange={(e) => setSecrets((x) => ({ ...x, [key]: e.target.value || undefined }))}
      />
    </div>
  );

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div className="card-head">
          <h2 id="settings-title">Configurações</h2>
          <button className="btn btn-icon" aria-label="Fechar" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        {locked && <div className="alert alert-info">As mudanças valem para a próxima sessão.</div>}

        <fieldset className="fieldset">
          <legend>Link público (túnel)</legend>
          {(
            [
              ['cloudflare-quick', 'Cloudflare Quick Tunnel (padrão)', 'Sem conta. Gera um link novo a cada sessão.'],
              ['cloudflare-named', 'Túnel Cloudflare nomeado', 'Usa sua conta/domínio Cloudflare, com endereço fixo.'],
              ['lan', 'Somente rede local', 'Para testes na mesma rede. Abre uma porta local.'],
            ] as const
          ).map(([v, t, d]) => (
            <label key={v} className="radio">
              <input type="radio" name="tunnel" checked={s.tunnelProvider === v} onChange={() => setS({ ...s, tunnelProvider: v })} />
              <span>
                <strong>{t}</strong>
                <small>{d}</small>
              </span>
            </label>
          ))}
          {s.tunnelProvider === 'cloudflare-named' && (
            <>
              <div className="field">
                <label className="label" htmlFor="host">
                  Endereço público (hostname)
                </label>
                <input
                  id="host"
                  className="input"
                  placeholder="stream.seudominio.com"
                  value={s.namedHostname}
                  onChange={(e) => setS({ ...s, namedHostname: e.target.value })}
                />
              </div>
              {secretField('namedToken', 'Token do túnel', initial.hasNamedToken)}
            </>
          )}
        </fieldset>

        <fieldset className="fieldset">
          <legend>STUN</legend>
          <textarea className="input mono" rows={2} value={stun} onChange={(e) => setStun(e.target.value)} />
        </fieldset>

        <fieldset className="fieldset">
          <legend>TURN (opcional)</legend>
          <p className="hint">Só é necessário quando a conexão direta entre as duas redes falha.</p>
          <div className="segmented">
            {(
              [
                ['off', 'Desligado'],
                ['static', 'Usuário e senha'],
                ['hmac', 'Segredo (coturn)'],
              ] as Array<[TurnMode, string]>
            ).map(([v, t]) => (
              <button key={v} className={s.turnMode === v ? 'on' : ''} onClick={() => setS({ ...s, turnMode: v })}>
                {t}
              </button>
            ))}
          </div>
          {s.turnMode !== 'off' && (
            <>
              <div className="field">
                <label className="label">URLs TURN (uma por linha)</label>
                <textarea
                  className="input mono"
                  rows={2}
                  placeholder="turn:turn.exemplo.com:3478?transport=udp"
                  value={turnUrls}
                  onChange={(e) => setTurnUrls(e.target.value)}
                />
              </div>
              {s.turnMode === 'static' && (
                <>
                  <div className="field">
                    <label className="label" htmlFor="tu">
                      Usuário
                    </label>
                    <input id="tu" className="input" value={s.turnUsername} onChange={(e) => setS({ ...s, turnUsername: e.target.value })} />
                  </div>
                  {secretField('turnCredential', 'Senha', initial.hasTurnCredential)}
                </>
              )}
              {s.turnMode === 'hmac' && secretField('turnSecret', 'Segredo compartilhado (use-auth-secret)', initial.hasTurnSecret)}
              <label className="radio">
                <input type="checkbox" checked={s.forceRelay} onChange={(e) => setS({ ...s, forceRelay: e.target.checked })} />
                <span>
                  <strong>Ocultar meu IP</strong>
                  <small>Toda a mídia passa pelo TURN; o espectador não vê o seu IP. Aumenta um pouco a latência.</small>
                </span>
              </label>
              {s.turnMode === 'static' && (
                <p className="hint warn-text">
                  No modo usuário/senha, a credencial do TURN é enviada ao espectador. Prefira o modo “Segredo”, que gera senhas temporárias.
                </p>
              )}
            </>
          )}
        </fieldset>

        {error && <div className="alert alert-danger">{error}</div>}
        <div className="actions end">
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btn-primary" onClick={save}>
            Salvar
          </button>
        </div>
      </div>
    </div>
  );
}
