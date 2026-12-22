// Raw message transport to the server.
//
// Production (Tauri): the TLS WebSocket is opened by the Rust shell, which
// accepts only the pinned certificate fingerprint (src-tauri/src/ws.rs).
//
// Browser dev mode: an INSECURE fallback using the browser's WebSocket. It is
// only reachable behind `import.meta.env.DEV`, which Vite replaces with the
// literal `false` in production builds, so the branch and the devSocket module
// are removed from the bundle at compile time. There is no runtime switch.
import { invoke, Channel } from '@tauri-apps/api/core';
import { isTauri } from './platform.js';

/** Returns the server certificate fingerprint without sending any data, or null in browser dev mode. */
export async function probeFingerprint(host, port) {
  if (isTauri) return invoke('tls_probe', { host, port });
  return null;
}

/**
 * Opens a transport.
 * @returns {Promise<{send(text:string):void, close():void, fingerprint:string|null, insecure:boolean, serverIp:string|null}>}
 *   fingerprint = the certificate fingerprint the client verified (null in dev mode),
 *   serverIp = the IP address the connection reached (used as an extra ICE candidate).
 */
export async function openTransport({ host, port, fingerprint, onMessage, onClose }) {
  if (isTauri) {
    if (!fingerprint) throw new Error('no pinned fingerprint');
    const channel = new Channel();
    let closed = false;
    channel.onmessage = (ev) => {
      if (ev.kind === 'message') onMessage(ev.data);
      else if (ev.kind === 'closed' && !closed) {
        closed = true;
        onClose(ev.code, ev.reason);
      }
    };
    const { id, peer_ip: serverIp } = await invoke('ws_connect', { host, port, fingerprint, onEvent: channel });
    return {
      fingerprint,
      insecure: false,
      serverIp: serverIp || null,
      send(text) {
        invoke('ws_send', { id, data: text }).catch(() => {});
      },
      close() {
        invoke('ws_close', { id }).catch(() => {});
      },
    };
  }

  if (import.meta.env.DEV) {
    const { openDevSocket } = await import('./devSocket.js');
    return openDevSocket({ host, port, onMessage, onClose });
  }

  throw new Error('SquadVoice must run inside the desktop app');
}
