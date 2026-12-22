import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { I18nProvider, errorText, systemLanguage, useT } from './i18n/index.jsx';
import { Session } from './lib/session.js';
import { loadOrCreateIdentity } from './lib/identity.js';
import { loadBookmarks, saveBookmarks, formatAddress } from './lib/bookmarks.js';
import { probeFingerprint } from './lib/transport.js';
import { isTauri } from './lib/platform.js';
import { audioSettings, setOutputDevice, setOutputLevels } from './lib/audio/index.js';
import { bindPushToTalk } from './lib/hotkey.js';
import { ChannelTree } from './components/ChannelTree.jsx';
import { ChatPanel } from './components/ChatPanel.jsx';
import { VoiceControls } from './components/VoiceControls.jsx';
import { ConnectDialog, TrustDialog } from './components/ConnectDialog.jsx';
import { PromptDialog } from './components/Dialog.jsx';
import { CameraPreview, ScreenShareView, ShareDialog } from './components/ScreenShare.jsx';
import { ContextMenu } from './components/ContextMenu.jsx';
import { BanDialog, ChannelDialog, ConfirmDialog, KickDialog, MoveChannelDialog, MoveClientDialog, ServerAdminDialog } from './components/AdminDialogs.jsx';
import { channelMenu, clientMenu, serverMenu } from './lib/menus.js';
import { VolumeSlider } from './components/VolumeSlider.jsx';
import { checkForUpdate } from './lib/updates.js';
import { IconKey, IconPlug, IconWarning } from './components/icons.jsx';
import { Info, ListTree, MessageSquare, Monitor, Music, Settings as SettingsIcon } from 'lucide-react';
import { loadSettings, useSettings } from './store/settings.js';
import { loadLayout, useLayout } from './store/layout.js';
import { useApplyAppearance } from './lib/appearance.js';
import { AppLayout } from './layout/AppLayout.jsx';
import { ViewMenu } from './layout/ViewMenu.jsx';
import { SettingsWindow } from './settings/SettingsWindow.jsx';
import { InfoPanel, SoundboardPlaceholder } from './components/InfoPanel.jsx';
import { IconButton, TooltipProvider } from './ui/index.jsx';

const session = new Session();
// Dev builds only: lets the e2e tests inspect the session (stripped from releases).
if (import.meta.env.DEV) window.__sv = session;

export default function App() {
  const loaded = useSettings((s) => s.loaded);
  const settings = useSettings((s) => s.settings);
  const [identity, setIdentity] = useState(null);
  const [bootError, setBootError] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const [, , id] = await Promise.all([loadSettings(), loadLayout(), loadOrCreateIdentity()]);
        setIdentity(id);
      } catch (e) {
        setBootError(String(e.message || e));
      }
    })();
  }, []);

  useApplyAppearance(settings.appearance);

  const language = settings.language || systemLanguage();
  if (bootError) return <div className="boot-error">{bootError}</div>;
  if (!loaded || !identity) return <div className="boot" />;
  return (
    <I18nProvider language={language}>
      <TooltipProvider>
        <Main settings={settings} identity={identity} setIdentity={setIdentity} />
      </TooltipProvider>
    </I18nProvider>
  );
}

function Main({ settings, identity, setIdentity }) {
  const updateSettings = useSettings((s) => s.update);
  const setIn = useSettings((s) => s.setIn);
  const hidden = useLayout((s) => s.layout.hidden);
  const t = useT();
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [bookmarks, setBookmarks] = useState([]);
  const [dialog, setDialog] = useState(null); // 'connect' | 'settings' | 'privilege' | {trust} | {joinPassword}
  const [selected, setSelected] = useState(0);
  const [toast, setToast] = useState(null);
  const [pttError, setPttError] = useState('');
  const [menu, setMenu] = useState(null); // { x, y, items }
  const [update, setUpdate] = useState(null); // { version, install, progress, error }

  // Look for a newer version shortly after start, then every 6 hours.
  useEffect(() => {
    let stopped = false;
    const run = () =>
      checkForUpdate()
        .then((u) => !stopped && u && setUpdate((cur) => (cur?.installing ? cur : u)))
        .catch((e) => console.warn('update check failed', e));
    const first = setTimeout(run, 5000);
    const every = setInterval(run, 6 * 3600 * 1000);
    return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(every);
    };
  }, []);
  const installUpdate = () => {
    if (!update || update.installing) return;
    setUpdate({ ...update, installing: true, progress: 0, error: '' });
    update
      .install((p) => setUpdate((u) => ({ ...u, progress: p })))
      .catch((e) => setUpdate((u) => ({ ...u, installing: false, error: String(e?.message || e) })));
  };
  // Audio settings for the voice engine, plus the Advanced network options.
  const { maxBitrate = 0, jitterBufferMs = 0 } = settings.advanced;
  const audio = useMemo(() => ({ ...audioSettings(settings), maxBitrate, jitterBufferMs }), [settings, maxBitrate, jitterBufferMs]);
  // Output device and volumes apply app-wide (voices, tests, later soundboard).
  useEffect(() => {
    setOutputLevels(audio);
  }, [audio]);
  useEffect(() => {
    setOutputDevice(audio.outputDeviceId);
  }, [audio.outputDeviceId]);
  const onMicLevel = useCallback((fn) => session.onMicLevel(fn), []);
  const onKeyframe = useCallback((kind, id) => session.requestKeyframe(kind, id), []);
  useEffect(() => session.setVideoSettings(settings.video || {}), [settings.video]);

  useEffect(() => session.setAudioSettings(audio), [audio]);

  // Local per-speaker volume / mute (by uid, survives reconnects).
  const userAudio = useMemo(() => settings.userAudio || {}, [settings.userAudio]);
  useEffect(() => session.setUserAudio(userAudio), [userAudio]);
  const setUserAudio = useCallback(
    (uid, patch, persist = true) => {
      const cur = { volume: 1, muted: false, hideVideo: false, ...(userAudio[uid] || {}), ...patch };
      const next = { ...userAudio };
      if (cur.volume === 1 && !cur.muted && !cur.hideVideo) delete next[uid];
      else next[uid] = cur;
      if (persist) updateSettings({ userAudio: next });
      else session.setUserAudio(next); // live while dragging the slider
    },
    [userAudio, updateSettings],
  );

  const watchedUid = state.watch ? state.clients[state.watch.clientId]?.uid : null;
  useEffect(() => {
    if (watchedUid && userAudio[watchedUid]?.hideVideo) session.unwatch();
  }, [watchedUid, userAudio]);

  // Tray menu follows the UI language.
  useEffect(() => {
    if (isTauri) invoke('tray_set_labels', { show: t('tray.show'), quit: t('tray.quit') }).catch(() => {});
  }, [t]);

  useEffect(() => {
    loadBookmarks().then((b) => {
      setBookmarks(b);
      if (state.status !== 'idle') return;
      const c = settings.connection;
      const auto = c.autoConnect && b.find((x) => x.id === c.autoConnectBookmark);
      if (auto) startConnect(auto, false);
      else setDialog('connect');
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
    watch: (kind, id) => session.watch(kind, id).catch(fail),
    privilegeToken: () => setDialog('privilege'),
    userAudio: (c) => userAudio[c.uid] || {},
    setUserAudio: (c, patch) => setUserAudio(c.uid, { ...patch, nick: c.nickname }),
    volumeSlider: (c) => <VolumeSlider initial={userAudio[c.uid]?.volume ?? 1} onChange={(v, persist) => setUserAudio(c.uid, { volume: v, nick: c.nickname }, persist)} />,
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
        <ViewMenu />
        <span className="spacer" />
        <span className={`status-pill ${state.status}`}>
          {t('status.' + state.status)}
          {connected && state.bookmark && <span className="muted"> · {formatAddress(state.bookmark)}</span>}
        </span>
        <IconButton label={t('menu.settings')} onClick={() => setDialog({ settings: 'appearance' })}>
          <SettingsIcon size={16} />
        </IconButton>
      </header>

      {update && (
        <div className="update-banner">
          <span>
            {update.error
              ? t('update.failed', { error: update.error })
              : update.installing
                ? t('update.installing', { percent: Math.round((update.progress || 0) * 100) })
                : t('update.available', { version: update.version })}
          </span>
          {!update.installing && (
            <>
              <button className="btn btn-sm btn-primary" onClick={installUpdate}>{t('update.install')}</button>
              <button className="btn btn-sm" onClick={() => setUpdate(null)}>{t('update.later')}</button>
            </>
          )}
        </div>
      )}
      {import.meta.env.DEV && state.insecure && (
        <div className="dev-banner"><IconWarning /> {t('status.insecureDev')}</div>
      )}
      {toast && <div key={toast.key} className={`toast toast-${toast.tone}`} onClick={() => setToast(null)}>{toast.text}</div>}

      <AppLayout
        visible={(id) => !hidden[id] && (id !== 'screen' || (connected && !!state.watch)) && (id !== 'chat' || connected)}
        panels={{
          tree: { title: t('panel.tree'), icon: ListTree, minSize: '120px', render: () => (
            <div className="left h-full overflow-auto">
          {connected ? (
            <ChannelTree
              state={state}
              selectedChannelId={selected}
              onSelect={setSelected}
              onJoin={onJoin}
              onWatch={(kind, id) => session.watch(kind, id).catch((e) => showToast(errorText(t, e)))}
              onContextMenu={openMenu}
              userAudio={userAudio}
              showAvatars={settings.appearance.showAvatars}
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
            </div>
          ) },
          chat: { title: t('panel.chat'), icon: MessageSquare, minSize: '160px', render: () => (
            <div className="right h-full">
              <ChatPanel
              state={state}
              channelId={selected}
              canDelete={state.permissions.includes('chat.delete') || (self?.channel_group === 'channel_admin' && selected === myChannel)}
              onSend={(id, text) => session.sendChat(id, text)}
              onLoadOlder={(id) => session.loadHistory(id, true)}
              onDismiss={(id, msgId) => session.dismissChat(id, msgId)}
              onDelete={(msgId) => session.deleteChat(msgId).catch((e) => showToast(errorText(t, e)))}
            />
            </div>
          ) },
          screen: { title: t('panel.screen'), icon: Monitor, minSize: '160px', render: () => state.watch && (
            <div className="right h-full">
              <ScreenShareView
              state={state}
              watch={state.watch}
              onClose={() => session.unwatch()}
              onQuality={(q) => session.setWatchQuality(q).catch((e) => showToast(errorText(t, e)))}
              onKeyframe={onKeyframe}
            />
            </div>
          ) },
          info: { title: t('panel.info'), icon: Info, render: () => <InfoPanel state={state} channelId={selected} /> },
          soundboard: { title: t('panel.soundboard'), icon: Music, render: () => <SoundboardPlaceholder /> },
          voice: { render: () => (
            <div className="voice-panel h-full">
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
        camera={state.camera}
        canCamera={state.permissions.includes('camera.share')}
        onCamera={() =>
          state.camera.sharing
            ? session.stopCamera()
            : session.startCamera().catch((e) => showToast(t('camera.failed', { error: e.name === 'NotAllowedError' ? t('camera.denied') : e.message || e.name })))
        }
        onUpdate={onUpdateSelf}
        onSettings={() => setDialog({ settings: 'audioInput' })}
      />
            </div>
          ) },
        }}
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
      {dialog?.settings && (
        <SettingsWindow
          initialSection={dialog.settings}
          identity={identity}
          onIdentity={setIdentity}
          bookmarks={bookmarks}
          onDeleteBookmark={deleteBookmark}
          pttError={pttError}
          onClose={() => setDialog(null)}
        />
      )}
      {connected && <CameraPreview stream={state.camera.stream} onStop={() => session.stopCamera()} />}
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
          preset={settings.screenShare.preset || 'detail'}
          onPreset={(p) => setIn('screenShare', { preset: p })}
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
