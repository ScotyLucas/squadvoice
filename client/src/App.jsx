import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { I18nProvider, errorText, systemLanguage, useT } from './i18n/index.jsx';
import { Session } from './lib/session.js';
import { loadOrCreateIdentity } from './lib/identity.js';
import { loadBookmarks, saveBookmarks, formatAddress } from './lib/bookmarks.js';
import { loadJSON, saveJSON } from './lib/storage.js';
import { probeFingerprint } from './lib/transport.js';
import { isTauri } from './lib/platform.js';
import { audioSettings } from './lib/audio.js';
import { bindPushToTalk } from './lib/hotkey.js';
import { ChannelTree } from './components/ChannelTree.jsx';
import { ChatPanel } from './components/ChatPanel.jsx';
import { VoiceControls } from './components/VoiceControls.jsx';
import { ConnectDialog, TrustDialog } from './components/ConnectDialog.jsx';
import { SettingsDialog } from './components/SettingsDialog.jsx';
import { PromptDialog } from './components/Dialog.jsx';
import { ScreenShareView, ShareDialog } from './components/ScreenShare.jsx';
import { ContextMenu } from './components/ContextMenu.jsx';
import { BanDialog, ChannelDialog, ConfirmDialog, KickDialog, MoveChannelDialog, MoveClientDialog, ServerAdminDialog } from './components/AdminDialogs.jsx';
import { channelMenu, clientMenu, serverMenu } from './lib/menus.js';
import { IconKey, IconPlug, IconWarning } from './components/icons.jsx';

const session = new Session();

export default function App() {
  const [settings, setSettings] = useState(null);
  const [identity, setIdentity] = useState(null);
  const [bootError, setBootError] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const [s, id] = await Promise.all([loadJSON('settings.json', {}), loadOrCreateIdentity()]);
        setSettings(s);
        setIdentity(id);
      } catch (e) {
        setBootError(String(e.message || e));
      }
    })();
  }, []);

  const updateSettings = useCallback((patch) => {
    setSettings((s) => {
      const next = { ...s, ...patch };
      saveJSON('settings.json', next).catch((e) => console.error(e));
      return next;
    });
  }, []);

  const language = settings?.language || systemLanguage();
  if (bootError) return <div className="boot-error">{bootError}</div>;
  if (!settings || !identity) return <div className="boot" />;
  return (
    <I18nProvider language={language}>
      <Main settings={settings} updateSettings={updateSettings} identity={identity} setIdentity={setIdentity} />
    </I18nProvider>
  );
}

function Main({ settings, updateSettings, identity, setIdentity }) {
  const t = useT();
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [bookmarks, setBookmarks] = useState([]);
  const [dialog, setDialog] = useState(null); // 'connect' | 'settings' | 'privilege' | {trust} | {joinPassword}
  const [selected, setSelected] = useState(0);
  const [toast, setToast] = useState(null);
  const [pttError, setPttError] = useState('');
  const [menu, setMenu] = useState(null); // { x, y, items }
  const audio = useMemo(() => audioSettings(settings), [settings]);
  const updateAudio = useCallback((patch) => updateSettings({ audio: { ...audio, ...patch } }), [audio, updateSettings]);
  const onMicLevel = useCallback((fn) => session.onMicLevel(fn), []);
  const onKeyframe = useCallback((id) => session.requestKeyframe(id), []);

  useEffect(() => session.setAudioSettings(audio), [audio]);

  // Tray menu follows the UI language.
  useEffect(() => {
    if (isTauri) invoke('tray_set_labels', { show: t('tray.show'), quit: t('tray.quit') }).catch(() => {});
  }, [t]);

  useEffect(() => {
    loadBookmarks().then((b) => {
      setBookmarks(b);
      if (state.status === 'idle') setDialog('connect');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const self = state.clients[state.selfId];
  const myChannel = self?.channel_id;
  const connected = state.status === 'connected';

  // Global push-to-talk hotkey, registered while connected in PTT mode.
  const pttActive = connected && audio.mode === 'ptt' && !!audio.pttKey;
  const pttKey = audio.pttKey;
  const pttBinding = useRef(null);
  useEffect(() => {
    if (!pttActive) {
      setPttError('');
      return;
    }
    let unbind = null;
    let cancelled = false;
    const chain = (pttBinding.current || Promise.resolve()).then(() =>
      bindPushToTalk(pttKey, (down) => session.setPushToTalk(down)).then(
        (u) => {
          setPttError('');
          if (cancelled) return u();
          unbind = u;
        },
        (e) => !cancelled && setPttError(String(e?.message || e)),
      ),
    );
    pttBinding.current = chain;
    return () => {
      cancelled = true;
      session.setPushToTalk(false);
      pttBinding.current = chain.then(() => unbind?.());
    };
  }, [pttActive, pttKey]);

  // The right panel follows your current channel.
  useEffect(() => {
    if (myChannel) setSelected(myChannel);
  }, [myChannel]);

  // The selected channel's chat is on screen: mark it read, load its history.
  useEffect(() => {
    session.setViewedChannel(connected ? selected : 0);
  }, [selected, connected]);

  useEffect(() => {
    document.title = connected && state.server ? `SquadVoice — ${state.server.name}` : 'SquadVoice';
  }, [connected, state.server]);

  const showToast = useCallback((text, tone = 'error') => {
    setToast({ text, tone, key: Date.now() });
  }, []);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(id);
  }, [toast]);

  const persistBookmark = async (b) => {
    const list = bookmarks.some((x) => x.id === b.id) ? bookmarks.map((x) => (x.id === b.id ? b : x)) : [...bookmarks, b];
    setBookmarks(list);
    await saveBookmarks(list);
  };

  const doConnect = async (bookmark, fingerprint, save) => {
    setDialog(null);
    const b = { ...bookmark, fingerprint: fingerprint || bookmark.fingerprint };
    if (save) await persistBookmark(b);
    updateSettings({ lastNickname: b.nickname });
    try {
      await session.connect({ bookmark: b, identity, fingerprint });
    } catch (e) {
      showToast(e.code === 'connect_failed' || !e.code ? t('error.connect_failed', { message: e.message }) : errorText(t, e));
    }
  };

  // Trust-on-first-use: probe the certificate (no data sent), compare with the pin.
  const startConnect = async (bookmark, save) => {
    setDialog(null);
    if (!isTauri) return doConnect(bookmark, null, save); // browser dev mode only
    let fp;
    try {
      fp = await probeFingerprint(bookmark.host, bookmark.port);
    } catch (e) {
      showToast(t('error.connect_failed', { message: String(e) }));
      return;
    }
    if (bookmark.fingerprint === fp) return doConnect(bookmark, fp, save);
    setDialog({ trust: { bookmark, fingerprint: fp, pinned: bookmark.fingerprint, save } });
  };

  const deleteBookmark = async (id) => {
    const list = bookmarks.filter((b) => b.id !== id);
    setBookmarks(list);
    await saveBookmarks(list);
  };

  const join = async (ch, password) => {
    try {
      await session.joinChannel(ch.id, password);
      setDialog(null);
    } catch (e) {
      if (e.code === 'bad_channel_password' && !password) {
        setDialog({ joinPassword: ch });
        return;
      }
      throw e;
    }
  };

  const onJoin = (ch) => {
    if (ch.id === myChannel) return;
    join(ch).catch((e) => showToast(errorText(t, e)));
  };

  // Moderation notices from the server (moved / kicked by someone, ...).
  useEffect(() => {
    session.setNoticeHandler((kind, d) => {
      const text = t('notice.' + kind, d) + (d.message ? ` (${d.message})` : '');
      showToast(text, kind.startsWith('other') ? 'ok' : 'error');
    });
    return () => session.setNoticeHandler(null);
  }, [t, showToast]);

  const fail = (e) => showToast(errorText(t, e));
  const menuActions = {
    join: (ch) => onJoin(ch),
    open: (d) => setDialog(d),
    watch: (id) => session.watchScreen(id).catch(fail),
    privilegeToken: () => setDialog('privilege'),
    assignServerGroup: (c, g) => session.assignServerGroup(c.uid, g).then(() => showToast(t('admin.groupSet', { nick: c.nickname, group: t('group.' + g) }), 'ok'), fail),
    assignChannelGroup: (c, g) => session.assignChannelGroup(c.uid, c.channel_id, g).then(() => showToast(t('admin.groupSet', { nick: c.nickname, group: t('cgroup.' + g) }), 'ok'), fail),
  };
  const openMenu = (e, kind, obj) => {
    const items = kind === 'server' ? serverMenu(state, t, menuActions) : kind === 'channel' ? channelMenu(state, t, obj, menuActions) : clientMenu(state, t, obj, menuActions);
    if (items.length) setMenu({ x: e.clientX, y: e.clientY, items });
  };
  const closeMenu = useCallback(() => setMenu(null), []);
  // Dialog actions close the dialog on success; errors stay in the dialog.
  const done = (p) => p.then(() => setDialog(null));

  const onUpdateSelf = (fields) => session.updateSelf(fields).catch((e) => showToast(errorText(t, e)));

  const disconnectNotice = useMemo(() => {
    if (state.status !== 'disconnected') return null;
    if (state.disconnectReason) {
      const key = 'disconnect.' + state.disconnectReason.reason;
      const s = t(key);
      return (s === key ? state.disconnectReason.message : s) + (state.disconnectReason.message && s !== key ? ` (${state.disconnectReason.message})` : '');
    }
    return state.error ? errorText(t, state.error) : null;
  }, [state.status, state.disconnectReason, state.error, t]);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <img src="/logo.svg" alt="" width="18" height="18" />
          <span>SquadVoice</span>
        </div>
        {connected || state.status === 'connecting' ? (
          <button className="btn btn-sm" onClick={() => session.disconnect()}>
            <IconPlug /> {t('menu.disconnect')}
          </button>
        ) : (
          <button className="btn btn-sm btn-primary" onClick={() => setDialog('connect')}>
            <IconPlug /> {t('menu.connect')}
          </button>
        )}
        {connected && (
          <button className="btn btn-sm" onClick={() => setDialog('privilege')}>
            <IconKey /> {t('menu.privilegeToken')}
          </button>
        )}
        <span className="spacer" />
        <span className={`status-pill ${state.status}`}>
          {t('status.' + state.status)}
          {connected && state.bookmark && <span className="muted"> · {formatAddress(state.bookmark)}</span>}
        </span>
      </header>

      {import.meta.env.DEV && state.insecure && (
        <div className="dev-banner"><IconWarning /> {t('status.insecureDev')}</div>
      )}
      {toast && <div key={toast.key} className={`toast toast-${toast.tone}`} onClick={() => setToast(null)}>{toast.text}</div>}

      <main className="main">
        <aside className="left">
          {connected ? (
            <ChannelTree
              state={state}
              selectedChannelId={selected}
              onSelect={setSelected}
              onJoin={onJoin}
              onWatch={(id) => session.watchScreen(id).catch((e) => showToast(errorText(t, e)))}
              onContextMenu={openMenu}
            />
          ) : (
            <div className="empty-state">
              {state.status === 'connecting' ? (
                <div className="muted">{t('status.connecting')}</div>
              ) : (
                <>
                  {disconnectNotice && <div className="notice">{disconnectNotice}</div>}
                  <button className="btn btn-primary" onClick={() => setDialog('connect')}>{t('menu.connect')}</button>
                </>
              )}
            </div>
          )}
        </aside>
        <section className="right">
          {connected && state.screen.watching ? (
            <ScreenShareView
              state={state}
              clientId={state.screen.watching}
              onClose={() => session.unwatchScreen()}
              onQuality={(q) => session.setScreenQuality(q).catch((e) => showToast(errorText(t, e)))}
              onKeyframe={onKeyframe}
            />
          ) : connected && (
            <ChatPanel
              state={state}
              channelId={selected}
              canDelete={state.permissions.includes('chat.delete') || (self?.channel_group === 'channel_admin' && selected === myChannel)}
              onSend={(id, text) => session.sendChat(id, text)}
              onLoadOlder={(id) => session.loadHistory(id, true)}
              onDismiss={(id, msgId) => session.dismissChat(id, msgId)}
              onDelete={(msgId) => session.deleteChat(msgId).catch((e) => showToast(errorText(t, e)))}
            />
          )}
        </section>
      </main>

      <VoiceControls
        self={self}
        connected={connected}
        voice={state.voice}
        audio={audio}
        pttError={pttError}
        onMicLevel={onMicLevel}
        screen={state.screen}
        canShare={state.permissions.includes('screen.share')}
        onShare={() => (state.screen.sharing ? session.stopScreenShare() : setDialog('share'))}
        onUpdate={onUpdateSelf}
        onSettings={() => setDialog('settings')}
      />

      {dialog === 'connect' && (
        <ConnectDialog
          bookmarks={bookmarks}
          defaultNickname={settings.lastNickname}
          onConnect={startConnect}
          onDelete={deleteBookmark}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.trust && (
        <TrustDialog
          address={formatAddress(dialog.trust.bookmark)}
          fingerprint={dialog.trust.fingerprint}
          pinned={dialog.trust.pinned}
          onCancel={() => setDialog(null)}
          onTrust={() => doConnect(dialog.trust.bookmark, dialog.trust.fingerprint, true)}
        />
      )}
      {dialog === 'settings' && (
        <SettingsDialog
          settings={settings}
          audio={audio}
          onAudio={updateAudio}
          pttError={pttError}
          identity={identity}
          onSettings={updateSettings}
          onIdentity={setIdentity}
          onClose={() => setDialog(null)}
        />
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}
      {dialog?.channelCreate !== undefined && (
        <ChannelDialog
          parent={dialog.channelCreate}
          onClose={() => setDialog(null)}
          onSubmit={(p) => done(session.createChannel({ ...p, parent_id: dialog.channelCreate?.id || 0 }))}
        />
      )}
      {dialog?.channelEdit && (
        <ChannelDialog
          channel={state.channels[dialog.channelEdit.id] || dialog.channelEdit}
          canSetDefault={state.permissions.includes('channel.modify')}
          onClose={() => setDialog(null)}
          onSubmit={(p) => done(session.updateChannel(dialog.channelEdit.id, p))}
        />
      )}
      {dialog?.channelMove && (
        <MoveChannelDialog
          channel={state.channels[dialog.channelMove.id] || dialog.channelMove}
          channels={state.channels}
          onClose={() => setDialog(null)}
          onSubmit={(parent, after) => done(session.moveChannel(dialog.channelMove.id, parent, after))}
        />
      )}
      {dialog?.channelDelete && (
        <ConfirmDialog
          title={t('admin.deleteTitle', { name: dialog.channelDelete.name })}
          text={t('admin.deleteText')}
          confirmLabel={t('admin.delete')}
          onClose={() => setDialog(null)}
          onConfirm={() => done(session.deleteChannel(dialog.channelDelete.id))}
        />
      )}
      {dialog?.clientMove && (
        <MoveClientDialog
          client={dialog.clientMove}
          channels={state.channels}
          onClose={() => setDialog(null)}
          onSubmit={(ch) => done(session.moveClient(dialog.clientMove.client_id, ch))}
        />
      )}
      {dialog?.kick && (
        <KickDialog
          client={dialog.kick.client}
          scope={dialog.kick.scope}
          onClose={() => setDialog(null)}
          onSubmit={(reason) => done(session.kickClient(dialog.kick.client.client_id, dialog.kick.scope, reason))}
        />
      )}
      {dialog?.ban && (
        <BanDialog
          client={dialog.ban}
          onClose={() => setDialog(null)}
          onSubmit={(b) => done(session.banClient({ clientId: dialog.ban.client_id, ...b }))}
        />
      )}
      {dialog?.serverAdmin && (
        <ServerAdminDialog state={state} session={session} initialTab={dialog.serverAdmin} onClose={() => setDialog(null)} />
      )}
      {dialog === 'share' && (
        <ShareDialog
          preset={settings.screenPreset || 'detail'}
          onPreset={(p) => updateSettings({ screenPreset: p })}
          onClose={() => setDialog(null)}
          onStart={(preset) => {
            setDialog(null);
            // Called directly from the click: the screen picker needs a user gesture.
            session.startScreenShare(preset).catch((e) => showToast(t('screen.failed', { error: e.message || e.name })));
          }}
        />
      )}
      {dialog === 'privilege' && (
        <PromptDialog
          title={t('privilege.title')}
          text={t('privilege.text')}
          label={t('privilege.title')}
          submitLabel={t('privilege.redeem')}
          onClose={() => setDialog(null)}
          onSubmit={async (token) => {
            try {
              const r = await session.redeemToken(token);
              setDialog(null);
              showToast(t('privilege.success', { group: t('group.' + r.server_group) }), 'ok');
            } catch (e) {
              throw new Error(errorText(t, e));
            }
          }}
        />
      )}
      {dialog?.joinPassword && (
        <PromptDialog
          title={t('tree.joinPassword')}
          text={t('tree.joinPasswordText', { channel: dialog.joinPassword.name })}
          label={t('tree.joinPassword')}
          type="password"
          submitLabel={t('tree.join')}
          onClose={() => setDialog(null)}
          onSubmit={async (pw) => {
            try {
              await join(dialog.joinPassword, pw);
            } catch (e) {
              throw new Error(errorText(t, e));
            }
          }}
        />
      )}
    </div>
  );
}
