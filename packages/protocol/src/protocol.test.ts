import { describe, expect, it } from 'vitest';
import {
  ControlMessageSchema,
  HostToServerSchema,
  MAX_MESSAGE_BYTES,
  ViewerToServerSchema,
  normalizeSlug,
  parseMessage,
} from './index';

const ROOM = 'AAAAAAAAAAAAAAAAAAAAAA';

describe('protocolo', () => {
  it('aceita join válido', () => {
    expect(parseMessage(ViewerToServerSchema, JSON.stringify({ type: 'join', roomId: ROOM }))).toEqual({
      type: 'join',
      roomId: ROOM,
    });
  });

  it('rejeita roomId com formato errado e aceita nomes de sala', () => {
    expect(parseMessage(ViewerToServerSchema, { type: 'join', roomId: 'ab' })).toBeNull();
    expect(parseMessage(ViewerToServerSchema, { type: 'join', roomId: 'Team Libid' })).toBeNull();
    expect(parseMessage(ViewerToServerSchema, { type: 'join', roomId: ROOM + '!' })).toBeNull();
    expect(parseMessage(ViewerToServerSchema, { type: 'join', roomId: 'teamlibid' })).not.toBeNull();
  });

  it('normaliza nomes de sala', () => {
    expect(normalizeSlug('TeamLibid')).toBe('teamlibid');
    expect(normalizeSlug('  Time Ação! ')).toBe('time-acao');
    expect(normalizeSlug('ab')).toBe('');
    expect(normalizeSlug('')).toBe('');
  });

  it('rejeita JSON inválido e tipos desconhecidos', () => {
    expect(parseMessage(ViewerToServerSchema, '{nope')).toBeNull();
    expect(parseMessage(ViewerToServerSchema, { type: 'offer', sdp: 'x' })).toBeNull();
    expect(parseMessage(ViewerToServerSchema, { type: 'hack' })).toBeNull();
  });

  it('rejeita mensagens grandes demais', () => {
    const big = JSON.stringify({ type: 'answer', sdp: 'a'.repeat(MAX_MESSAGE_BYTES) });
    expect(parseMessage(ViewerToServerSchema, big)).toBeNull();
  });

  it('aceita ICE nulo (fim de candidatos)', () => {
    expect(parseMessage(HostToServerSchema, { type: 'ice', viewerId: 'abcdefgh123', candidate: null })).toEqual({
      type: 'ice',
      viewerId: 'abcdefgh123',
      candidate: null,
    });
    expect(parseMessage(HostToServerSchema, { type: 'ice', candidate: null })).toBeNull();
  });

  it('valida mensagens de controle', () => {
    expect(parseMessage(ControlMessageSchema, { type: 'paused' })).toEqual({ type: 'paused' });
    expect(parseMessage(ControlMessageSchema, { type: 'quality', width: 1 })).toBeNull();
  });
});
