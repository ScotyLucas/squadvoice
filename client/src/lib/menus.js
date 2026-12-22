// Context menu contents for the channel tree. Items only reflect what the
// UI expects to be allowed; the server enforces every permission.

const RANK = { admin: 3, moderator: 2, guest: 1 };

function isInside(channels, id, ancestor) {
  for (let c = channels[id]; c; c = channels[c.parent_id]) if (c.id === ancestor) return true;
  return false;
}

export function permissionHelpers(state) {
  const me = state.clients[state.selfId];
  const has = (p) => state.permissions.includes(p);
  // Channel admin rights apply to the channel (and its subchannels) where we
  // hold the group. The client only knows the group of its current channel.
  const channelAdminOf = (channelId) =>
    me?.channel_group === 'channel_admin' && isInside(state.channels, channelId, me.channel_id);
  const canActOn = (c) => c.client_id !== state.selfId && (RANK[state.myServerGroup] || 0) >= (RANK[c.server_group] || 0);
  const serverAdmin = has('server.modify') || has('client.ban') || has('group.modify') || has('group.assign') || has('privilege.create');
  return { me, has, channelAdminOf, canActOn, serverAdmin };
}

/** @param a actions: { join, open(dialog), assignServerGroup, assignChannelGroup, watch, privilegeToken } */
export function serverMenu(state, t, a) {
  const { has, serverAdmin } = permissionHelpers(state);
  const items = [];
  if (has('channel.create')) items.push({ label: t('admin.createChannel'), onClick: () => a.open({ channelCreate: null }) });
  if (serverAdmin) items.push({ label: t('admin.serverTitle') + '…', onClick: () => a.open({ serverAdmin: 'settings' }) });
  if (items.length) items.push('separator');
  items.push({ label: t('menu.privilegeToken') + '…', onClick: a.privilegeToken });
  return items;
}

export function channelMenu(state, t, ch, a) {
  const { me, has, channelAdminOf } = permissionHelpers(state);
  const items = [];
  if (me?.channel_id !== ch.id) items.push({ label: t('admin.join'), onClick: () => a.join(ch) });
  const admin = [];
  if (has('channel.create')) admin.push({ label: t('admin.createSubchannel', { name: ch.name }), onClick: () => a.open({ channelCreate: ch }) });
  if (has('channel.modify') || channelAdminOf(ch.id)) admin.push({ label: t('admin.edit'), onClick: () => a.open({ channelEdit: ch }) });
  if (has('channel.modify')) admin.push({ label: t('admin.moveEllipsis'), onClick: () => a.open({ channelMove: ch }) });
  if (has('channel.delete') && !ch.is_default) admin.push({ label: t('admin.delete'), danger: true, onClick: () => a.open({ channelDelete: ch }) });
  if (admin.length) {
    if (items.length) items.push('separator');
    items.push(...admin);
  }
  return items;
}

export function clientMenu(state, t, c, a) {
  const { me, has, channelAdminOf, canActOn } = permissionHelpers(state);
  const items = [];
  const self = c.client_id === state.selfId;
  const hidden = !self && !!a.userAudio(c).hideVideo;
  if (!hidden && c.screen_sharing && !self && c.channel_id === me?.channel_id) items.push({ label: t('screen.watch', { nick: c.nickname }), onClick: () => a.watch('screen', c.client_id) });
  if (!hidden && c.camera_sharing && !self && c.channel_id === me?.channel_id) items.push({ label: t('camera.watch', { nick: c.nickname }), onClick: () => a.watch('camera', c.client_id) });
  if (self) return items;
  // Local playback (only affects what you hear).
  const ua = a.userAudio(c);
  items.push({ section: t('local.title') });
  items.push({ custom: a.volumeSlider(c) });
  items.push({ label: t('local.mute'), checked: !!ua.muted, onClick: () => a.setUserAudio(c, { muted: !ua.muted }) });
  items.push({ label: t('local.hideVideo'), checked: !!ua.hideVideo, onClick: () => a.setUserAudio(c, { hideVideo: !ua.hideVideo }) });
  const act = canActOn(c);
  const mod = [];
  if (has('client.move') && act) mod.push({ label: t('admin.moveClientEllipsis'), onClick: () => a.open({ clientMove: c }) });
  if ((has('client.kick_channel') || channelAdminOf(c.channel_id)) && act && !state.channels[c.channel_id]?.is_default) {
    mod.push({ label: t('admin.kickChannel'), onClick: () => a.open({ kick: { client: c, scope: 'channel' } }) });
  }
  if (has('client.kick_server') && act) mod.push({ label: t('admin.kickServer'), danger: true, onClick: () => a.open({ kick: { client: c, scope: 'server' } }) });
  if (has('client.ban') && act) mod.push({ label: t('admin.banEllipsis'), danger: true, onClick: () => a.open({ ban: c }) });
  if (mod.length) {
    if (items.length) items.push('separator');
    items.push(...mod);
  }
  if (has('group.assign') && act) {
    items.push({ section: t('admin.serverGroup') });
    for (const g of ['admin', 'moderator', 'guest']) {
      if ((RANK[g] || 0) > (RANK[state.myServerGroup] || 0)) continue;
      items.push({ label: t('group.' + g), checked: c.server_group === g, disabled: c.server_group === g, onClick: () => a.assignServerGroup(c, g) });
    }
  }
  const ca = channelAdminOf(c.channel_id);
  if (has('group.assign') || ca) {
    items.push({ section: t('admin.channelGroupIn', { channel: state.channels[c.channel_id]?.name || '' }) });
    for (const g of ['channel_admin', 'operator', 'member']) {
      const allowed = has('group.assign') || (g !== 'channel_admin' && c.channel_group !== 'channel_admin');
      items.push({ label: t('cgroup.' + g), checked: c.channel_group === g, disabled: !allowed || c.channel_group === g, onClick: () => a.assignChannelGroup(c, g) });
    }
  }
  return items;
}
