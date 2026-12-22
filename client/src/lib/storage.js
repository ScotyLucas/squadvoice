// Small JSON files in the app data directory (Tauri) or localStorage (browser dev).
import { invoke } from '@tauri-apps/api/core';
import { isTauri } from './platform.js';

export async function loadJSON(name, fallback) {
  try {
    let text;
    if (isTauri) {
      text = await invoke('app_file_read', { name });
    } else {
      text = localStorage.getItem('squadvoice:' + name);
    }
    if (text == null) return fallback;
    return JSON.parse(text);
  } catch (e) {
    console.error('loadJSON', name, e);
    return fallback;
  }
}

export async function saveJSON(name, value) {
  const text = JSON.stringify(value, null, 2);
  if (isTauri) {
    await invoke('app_file_write', { name, contents: text });
  } else {
    localStorage.setItem('squadvoice:' + name, text);
  }
}
