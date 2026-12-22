// INSECURE-DEV-FALLBACK
// Browser-only development transport. Imported exclusively from a branch
// guarded by `import.meta.env.DEV`, so it never ships in a production build.
// The browser validates TLS itself (accept the self-signed cert by opening
// https://host:port/ once); no fingerprint pinning or channel binding happens.

if (!import.meta.env.DEV) {
  throw new Error('devSocket must not be used in production builds');
}

export function openDevSocket({ host, port, onMessage, onClose }) {
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://${h}:${port}/ws`);
    let opened = false;
    ws.onopen = () => {
      opened = true;
      console.warn('[SquadVoice] INSECURE dev transport in use: certificate is not pinned.');
      resolve({
        fingerprint: null,
        insecure: true,
        serverIp: /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : null,
        send: (text) => ws.readyState === WebSocket.OPEN && ws.send(text),
        close: () => ws.close(1000),
      });
    };
    ws.onmessage = (ev) => typeof ev.data === 'string' && onMessage(ev.data);
    ws.onclose = (ev) => {
      if (!opened) {
        reject(new Error(`WebSocket failed. Open https://${h}:${port}/ in this browser and accept the certificate first.`));
        return;
      }
      onClose(ev.code, ev.reason);
    };
  });
}
