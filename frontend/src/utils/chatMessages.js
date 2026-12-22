/**
 * Pure helpers for chat message/error/wallpaper handling.
 *
 * Extracted verbatim from ChatPage.jsx — no React dependencies.
 */

import { WALLPAPER_OPTIONS } from './chatPageConstants';
import { resolveBackgroundPresetId } from './backgroundPresets';

export const CUSTOM_UPLOAD_WALLPAPER_ID = 'custom_upload';
export const CHARACTER_UPLOAD_WALLPAPER_ID = 'character_upload';
export const CHARACTER_PICTURE_WALLPAPER_ID = 'character_picture';
export const DEFAULT_WALLPAPER_ID = 'none';

const resolvePresetWallpaperId = (wallpaperId) => {
  if (typeof wallpaperId !== 'string') return null;
  const resolvedId = resolveBackgroundPresetId(wallpaperId);
  return WALLPAPER_OPTIONS.some((option) => option.id === resolvedId) ? resolvedId : null;
};

/**
 * The wallpaper a character shows before the user saves an override of their own.
 * Mirrors the creator's `background` config; anything missing falls back to plain.
 */
export const getCharacterDefaultWallpaperId = (background, character = null) => {
  if (!background || typeof background !== 'object') return DEFAULT_WALLPAPER_ID;
  if (background.type === 'preset') {
    return resolvePresetWallpaperId(background.preset_id) || DEFAULT_WALLPAPER_ID;
  }
  if (background.type === 'upload' && background.url) return CHARACTER_UPLOAD_WALLPAPER_ID;
  if (background.type === 'character_picture' && character?.picture) return CHARACTER_PICTURE_WALLPAPER_ID;
  return DEFAULT_WALLPAPER_ID;
};

/**
 * Resolve a stored/picked wallpaper id to what should actually be shown.
 *
 * Uploaded custom images only exist as in-memory blob URLs, so they are not
 * persistable and fall back to the character's default wallpaper. Unknown ids
 * and character-owned images that are no longer available fall back the same way.
 */
export const resolveConfigWallpaperId = (wallpaperId, background, character = null) => {
  const fallback = getCharacterDefaultWallpaperId(background, character);
  if (typeof wallpaperId !== 'string') return fallback;

  const presetId = resolvePresetWallpaperId(wallpaperId);
  if (presetId) return presetId;

  if (wallpaperId === CHARACTER_PICTURE_WALLPAPER_ID && character?.picture) {
    return CHARACTER_PICTURE_WALLPAPER_ID;
  }
  if (wallpaperId === CHARACTER_UPLOAD_WALLPAPER_ID && background?.type === 'upload' && background?.url) {
    return CHARACTER_UPLOAD_WALLPAPER_ID;
  }
  return fallback;
};

export const getChatErrorMessage = (errorPayload) => {
  if (errorPayload?.error === 'ACCOUNT_BANNED') {
    const until = errorPayload?.ban_until
      ? `，封禁将于 ${new Date(errorPayload.ban_until).toLocaleDateString()} 解除`
      : '，该封禁为永久封禁';
    return `您的账号已被封禁${until}，无法发送消息。`;
  }
  if (errorPayload?.error === 'CREDIT_CAP_REACHED') {
    return errorPayload?.message || '已达到点数额度上限，当前点数相关操作已受限。';
  }
  if (errorPayload?.error === 'DAILY_MESSAGE_CAP_REACHED') {
    const remaining = Number(errorPayload?.limits?.remaining_messages ?? 0);
    if (remaining <= 0) {
      return '已达到今日消息上限，请明天再试，或升级 Pro 解锁无限消息。';
    }
    return errorPayload?.message || '已达到今日消息上限。';
  }
  if (errorPayload?.error === 'CONTEXT_WINDOW_EXCEEDED') {
    return errorPayload?.message || '当前消息仍超出模型上下文限制，请缩短内容后重试。';
  }
  if (
    errorPayload?.error === 'VISION_NOT_SUPPORTED'
    || errorPayload?.error === 'INVALID_IMAGE_IDS'
    || errorPayload?.error === 'INVALID_IMAGE_TARGET'
  ) {
    return errorPayload?.message || '图片无效或当前模型不支持图片输入。';
  }
  if (typeof errorPayload?.error === 'string') {
    return errorPayload.error;
  }
  return 'Failed to send message. Please try again.';
};

export const compactMessagesForRequest = (allMessages) => {
  if (!Array.isArray(allMessages)) return [];

  return allMessages.filter(
    (message) => message && typeof message === 'object' && message.role && typeof message.content === 'string'
  );
};

/**
 * Resolve the raw `{ id, url }` wallpaper selection into the object the UI
 * actually renders.
 *
 * A selection with no `url` is a preset (or "none"), looked up by id in
 * WALLPAPER_OPTIONS; ids retired in favour of a gradient are aliased first so
 * older characters keep a background. Anything unknown falls back to the first
 * option ('none').
 *
 * The returned object always carries a `kind` — 'none' | 'gradient' | 'image' —
 * which is what the chat surface switches on. Do not test `url` for "is there a
 * background": gradient presets have none.
 */
export const getSelectedWallpaper = (wallpaper) => {
  if (wallpaper.id === 'none' || !wallpaper.url) {
    const preset = WALLPAPER_OPTIONS.find((o) => o.id === resolveBackgroundPresetId(wallpaper.id));
    return preset || WALLPAPER_OPTIONS[0];
  }
  return { id: wallpaper.id, kind: 'image', url: wallpaper.url, css: null };
};
