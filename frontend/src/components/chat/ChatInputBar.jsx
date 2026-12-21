import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ContextWindowIndicator from '../ContextWindowIndicator';
import ImagePreview from '../ImagePreview';
import { CreditLockedBanner, BanBanner } from '../ChatBanners';
import { isCreditLocked } from '../../utils/creditCheck';
import {
  CHAT_INPUT_BASE_HEIGHT,
  CHAT_INPUT_INLINE_ACTIONS_PADDING,
  CHAT_INPUT_INLINE_WAVE_GUTTER,
  CHAT_INPUT_MAX_HEIGHT,
} from '../../utils/chatPageConstants';
import { getChromeSurface } from '../../utils/backgroundPresets';
import ChatVoiceButton from './ChatVoiceButton';
import ChatSendButton from './ChatSendButton';
import { useAutoResizeTextarea } from '../../hooks/useAutoResizeTextarea';
import { useVoiceInput } from '../../hooks/useVoiceInput';
import { useChatRuntimeValue } from '../../hooks/useChatRuntimeState';
import { useContextWindowUsage } from '../../hooks/useContextWindowUsage';
import { loadChatDraft, saveChatDraft } from '../../utils/chatDraftStorage';
import { convertImageToJpeg } from '../../utils/imageUtils';
import { fetchJson } from '../../lib/apiClient';
import './ChatInputBar.css';

const MAX_CHAT_IMAGE_FILE_BYTES = 10 * 1024 * 1024;
const SUPPORTED_CHAT_IMAGE_MIME_TYPES = new Set([
  'image/bmp',
  'image/gif',
  'image/heic',
  'image/heic-sequence',
  'image/heif',
  'image/heif-sequence',
  'image/jpeg',
  'image/png',
  'image/tiff',
  'image/webp',
]);
const SUPPORTED_CHAT_IMAGE_FILE_EXTENSIONS = /\.(?:bmp|gif|heic|heif|jpe?g|png|tiff?|webp)$/i;
const GIF_FILE_EXTENSION = /\.gif$/i;
// HEIC/HEIF is intentionally omitted so iOS transcodes library picks to JPEG.
const CHAT_IMAGE_ACCEPT = 'image/bmp,image/gif,image/jpeg,image/png,image/tiff,image/webp';
const SUPPORTED_CHAT_IMAGE_HINT = '请选择 JPEG、PNG、GIF、WebP、HEIC、HEIF、BMP 或 TIFF 图片。';
const CHAT_IMAGE_DROP_HINT = '支持 JPEG、PNG、GIF、WebP、HEIC、HEIF、BMP 和 TIFF';
const CHAT_IMAGE_UPLOAD_ERROR_MESSAGES = new Map([
  ['Image too large.', '图片不能超过 10 MB。'],
  ['Unable to read the uploaded image.', '无法读取上传的图片。'],
  ['Unable to save the uploaded image.', '图片保存失败，请稍后重试。'],
  ['UPLOAD_BANNED', '您已被限制上传图片。'],
  [
    'Unsupported image format. Upload a JPEG, PNG, GIF, WebP, BMP, or TIFF.',
    '不支持的图片格式。请选择 JPEG、PNG、GIF、WebP、HEIC、HEIF、BMP 或 TIFF 图片。',
  ],
  [
    'Unsupported image format. Upload a JPEG, PNG, GIF, WebP, BMP, TIFF, HEIC, or HEIF.',
    '不支持的图片格式。请选择 JPEG、PNG、GIF、WebP、HEIC、HEIF、BMP 或 TIFF 图片。',
  ],
  ['The uploaded file is not a valid supported image.', '图片文件无效或格式不受支持。'],
  ['Image dimensions are too large.', '图片尺寸过大。'],
  ['Image dimensions must be larger than 10 pixels.', '图片尺寸过小，宽高需大于 10 像素。'],
  ['Image aspect ratio must not exceed 200:1.', '图片宽高比不能超过 200:1。'],
]);

function isSupportedChatImageFile(file) {
  const mimeType = (file.type || '').toLowerCase();
  if (SUPPORTED_CHAT_IMAGE_MIME_TYPES.has(mimeType)) {
    return true;
  }
  // iOS sometimes hands over HEIC/HEIF (or other images) with an empty or
  // generic MIME type, so fall back to the filename extension.
  if (!mimeType || mimeType === 'application/octet-stream') {
    return SUPPORTED_CHAT_IMAGE_FILE_EXTENSIONS.test(file.name || '');
  }
  return false;
}

function isGifChatImageFile(file) {
  const mimeType = (file.type || '').toLowerCase();
  return mimeType === 'image/gif' || GIF_FILE_EXTENSION.test(file.name || '');
}

function dataTransferHasFiles(dataTransfer) {
  if (!dataTransfer) return false;
  const { types } = dataTransfer;
  if (types) {
    for (const type of Array.from(types)) {
      if (type === 'Files' || type === 'application/x-moz-file') {
        return true;
      }
    }
  }
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind === 'file') {
        return true;
      }
    }
  }
  return false;
}

function getClipboardImageFiles(clipboardData) {
  if (!clipboardData) return [];
  const files = [];
  const seen = new Set();
  const addFile = (file) => {
    if (!file || seen.has(file)) return;
    const mimeType = (file.type || '').toLowerCase();
    if (mimeType.startsWith('image/') || isSupportedChatImageFile(file)) {
      seen.add(file);
      files.push(file);
    }
  };
  for (const item of Array.from(clipboardData.items || [])) {
    if (item.kind === 'file') {
      addFile(item.getAsFile());
    }
  }
  if (files.length === 0) {
    for (const file of Array.from(clipboardData.files || [])) {
      addFile(file);
    }
  }
  return files;
}

function localizedChatImageUploadError(message) {
  const key = typeof message === 'string' ? message.trim() : '';
  if (CHAT_IMAGE_UPLOAD_ERROR_MESSAGES.has(key)) {
    return CHAT_IMAGE_UPLOAD_ERROR_MESSAGES.get(key);
  }
  const statusMatch = /^Request failed with (\d+)$/.exec(key);
  if (statusMatch) {
    return `请求失败（${statusMatch[1]}）`;
  }
  if (/[\u4e00-\u9fff]/.test(key)) {
    return key;
  }
  return '请稍后重试。';
}

// Bars the recording waveform shows: the most recent samples, one per bar. The
// sheet sizes the slot from this count (`.chat-composer-wave` in ChatInputBar.css).
const WAVE_BAR_COUNT = 28;
// Rolling history sampled every 65ms; the wave renders its tail. Oversampling
// gives the strip a bit of scrollback so it moves rather than snapping.
const WAVE_SAMPLE_BUFFER = 80;
// Per-bar emphasis so the strip reads as a wave rather than a flat block of
// identical columns; indexed modulo the bar count.
const WAVE_BAR_SHAPES = [
  0.58, 0.82, 1, 0.72, 0.94, 0.68, 0.88, 0.62, 0.74, 0.92,
  0.66, 0.86, 0.7, 0.96, 0.6, 0.84, 0.98, 0.7, 0.9, 0.64,
  0.8, 0.76, 0.94, 0.66, 0.88, 0.72, 0.96, 0.62,
];

function ChatContextUsageIndicator({ chatState, advancedChatConfig }) {
  const messages = useChatRuntimeValue(chatState, 'contextUsageMessages');
  const serverContextWindowUsage = useChatRuntimeValue(chatState, 'serverContextWindowUsage');
  const {
    contextWindowUsage,
    contextUsagePercent,
    pieRadius,
    pieCircumference,
    pieStrokeOffset,
  } = useContextWindowUsage({ messages, advancedChatConfig, serverContextWindowUsage });

  return (
    <ContextWindowIndicator
      contextWindowUsage={contextWindowUsage}
      serverContextWindowUsage={serverContextWindowUsage}
      contextUsagePercent={contextUsagePercent}
      pieRadius={pieRadius}
      pieCircumference={pieCircumference}
      pieStrokeOffset={pieStrokeOffset}
      inputHeight={CHAT_INPUT_BASE_HEIGHT}
    />
  );
}

/**
 * Bottom composer area of the chat: ban / credit-lock banners, the context
 * window indicator, the auto-resizing textarea with image, voice, and send
 * actions, and the AI disclaimer line.
 *
 * `ChatPage` only supplies the current chat context and send action; draft
 * editing stays local so keystrokes do not render the page or message list.
 * `isCreditLocked(creditLimits)` is a pure
 * helper and used to be called four times per render (banner, textarea, voice
 * button, send button); it is hoisted to a single call here — identical output.
 */
const ChatInputBar = React.memo(function ChatInputBar({
  onSend,
  selectedWallpaper,
  isMobile,
  chatContentRailStyle,
  userBanType,
  userBanUntil,
  creditLimits,
  chatState,
  advancedChatConfig,
  sessionToken,
  toast,
  draftStorageKey,
  draftFallbackKey,
  inputRef,
  inputSetterRef,
  onAbort,
}) {
  const { isStreaming, sending } = useChatRuntimeValue(chatState, 'sendStatus');
  const [input, setInputState] = useState('');
  const [imageAttachments, setImageAttachments] = useState([]);
  const [isFileDragActive, setIsFileDragActive] = useState(false);
  const localInputRef = useRef(input);
  const activeDraftKeyRef = useRef(null);
  const textareaRef = useRef(null);
  const imageInputRef = useRef(null);
  const imagePreviewUrlsRef = useRef(new Set());
  const imageUploadControllersRef = useRef(new Set());
  const dragEntryDepthRef = useRef(0);
  const setInput = useCallback((nextInput) => {
    const nextValue = typeof nextInput === 'function' ? nextInput(localInputRef.current) : nextInput;
    const value = typeof nextValue === 'string' ? nextValue : '';
    localInputRef.current = value;
    inputRef.current = value;
    setInputState(value);
  }, [inputRef]);
  localInputRef.current = input;

  const {
    isRecording,
    isTranscribing,
    recordingLevel,
    handleVoiceToggle,
    stopVoiceInput,
    closeVoiceConnection,
  } = useVoiceInput({ sessionToken, input, setInput, toast });
  // Trailing room the one-line layout reserves for the actions. While recording
  // the waveform joins them, so the reservation grows and the text wraps sooner;
  // the textarea is measured against this exact value.
  const inlinePaddingRight = isRecording
    ? `calc(${CHAT_INPUT_INLINE_ACTIONS_PADDING} + ${CHAT_INPUT_INLINE_WAVE_GUTTER})`
    : CHAT_INPUT_INLINE_ACTIONS_PADDING;
  const { handleInputChange, isMultiline } = useAutoResizeTextarea({
    textareaRef,
    input,
    setInput,
    inlinePaddingRight,
  });
  const creditLocked = isCreditLocked(creditLimits);
  const imageUploadDisabled = sending || creditLocked;
  const imageUploadDisabledRef = useRef(imageUploadDisabled);
  imageUploadDisabledRef.current = imageUploadDisabled;
  // Dev-only UI preview: append ?preview=credit-locked (or -pro-broke) to the chat URL.
  const previewCreditLock = import.meta.env.DEV
    ? new URLSearchParams(window.location.search).get('preview') || ''
    : '';
  const previewLimits = previewCreditLock === 'credit-locked-pro-broke'
    ? {
        cap_reached: true,
        broke: true,
        is_pro: true,
        cap_scope: 'monthly',
        credit_cap: 10000,
        used_credits: 10000,
        monthly_credit_usage: 10000,
        remaining_credits: 0,
        purchased_credit_balance: 0,
      }
    : previewCreditLock === 'credit-locked'
      ? {
          cap_reached: true,
          broke: false,
          is_pro: false,
          cap_scope: 'daily',
          credit_cap: 100,
          used_credits: 100,
          daily_credit_usage: 100,
          remaining_credits: 0,
          free_credit_balance: 0,
          free_credit_max_accumulation: 100,
          free_credit_refill_amount: 3,
          free_credit_refill_interval_seconds: 3600,
          purchased_credit_balance: 0,
        }
      : null;
  const chromeSurface = getChromeSurface(selectedWallpaper?.kind);
  // Rolling history of level samples, one per sampling tick, rendered by the
  // waveform's last WAVE_BAR_COUNT entries.
  const [waveformSamples, setWaveformSamples] = useState(() => Array(WAVE_SAMPLE_BUFFER).fill(0.025));
  const recordingLevelRef = useRef(recordingLevel);

  useEffect(() => {
    recordingLevelRef.current = recordingLevel;
  }, [recordingLevel]);

  useEffect(() => {
    if (!draftStorageKey) return;

    if (activeDraftKeyRef.current !== draftStorageKey) {
      activeDraftKeyRef.current = draftStorageKey;
      setInput(loadChatDraft(draftStorageKey, draftFallbackKey));
      setImageAttachments([]);
      return;
    }

    saveChatDraft(draftStorageKey, input);
  }, [draftStorageKey, draftFallbackKey, input, setInput]);

  useEffect(() => {
    const activePreviewUrls = new Set(imageAttachments.map((attachment) => attachment.previewUrl));
    for (const previewUrl of imagePreviewUrlsRef.current) {
      if (!activePreviewUrls.has(previewUrl)) {
        URL.revokeObjectURL(previewUrl);
        imagePreviewUrlsRef.current.delete(previewUrl);
      }
    }
  }, [imageAttachments]);

  useEffect(() => () => {
    for (const previewUrl of imagePreviewUrlsRef.current) {
      URL.revokeObjectURL(previewUrl);
    }
    for (const controller of imageUploadControllersRef.current) {
      controller.abort();
    }
  }, []);

  useEffect(() => {
    inputSetterRef.current = setInput;
    return () => {
      if (inputSetterRef.current === setInput) {
        inputSetterRef.current = null;
      }
      closeVoiceConnection();
    };
  }, [closeVoiceConnection, inputSetterRef, setInput]);

  useEffect(() => {
    if (!isRecording) {
      setWaveformSamples(Array(WAVE_SAMPLE_BUFFER).fill(0.025));
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      const level = Math.max(0.025, Math.min(1, recordingLevelRef.current));
      setWaveformSamples((samples) => [...samples.slice(1), level]);
    }, 65);

    return () => window.clearInterval(intervalId);
  }, [isRecording]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (sending || creditLocked) return;
    if (imageAttachments.some((attachment) => attachment.status === 'uploading')) {
      toast.show('请等待图片上传完成后再发送。', { type: 'warning' });
      return;
    }
    if (imageAttachments.some((attachment) => attachment.status === 'failed')) {
      toast.show('请移除上传失败的图片后再发送。', { type: 'warning' });
      return;
    }
    await stopVoiceInput();
    const uploadedAttachments = imageAttachments.filter((attachment) => attachment.status === 'uploaded');
    const imageIds = uploadedAttachments.map((attachment) => attachment.imageId);
    const imageUrls = uploadedAttachments.map((attachment) => attachment.imageUrl);
    // Clear previews as soon as the send is dispatched rather than waiting for
    // onSend, which resolves only when the reply stream finishes. Images are
    // not put back if the request fails: the user can re-upload them, which is
    // simpler and safer than holding on to revoked preview URLs.
    if (uploadedAttachments.length > 0) {
      setImageAttachments((previous) => previous.filter(
        (attachment) => !uploadedAttachments.some((submitted) => submitted.id === attachment.id),
      ));
    }
    await onSend(event, imageIds, imageUrls);
  };

  const addChatImageFiles = useCallback(async (rawFiles, { source = 'picker' } = {}) => {
    const files = Array.from(rawFiles || []);
    if (files.length === 0) return;
    if (imageUploadDisabledRef.current) {
      toast.show('当前无法添加图片，请稍后再试。', { type: 'warning' });
      return;
    }

    let feedbackShown = false;
    for (const file of files) {
      if (!isSupportedChatImageFile(file)) {
        toast.show(SUPPORTED_CHAT_IMAGE_HINT, { type: 'error' });
        continue;
      }
      if (file.size > MAX_CHAT_IMAGE_FILE_BYTES) {
        toast.show('图片不能超过 10 MB。', { type: 'error' });
        continue;
      }

      if (!feedbackShown && source === 'paste') {
        toast.show('已从剪贴板添加图片。', { type: 'success', duration: 3000 });
        feedbackShown = true;
      } else if (!feedbackShown && source === 'drop') {
        toast.show('已添加拖入的图片。', { type: 'success', duration: 3000 });
        feedbackShown = true;
      }

      // Re-encode photos to JPEG in the browser: HEIC/HEIF from iPhone cameras
      // would otherwise be rejected, and downscaling shrinks mobile uploads.
      // GIFs are sent untouched so their animation is preserved.
      let uploadFile = file;
      if (!isGifChatImageFile(file)) {
        try {
          uploadFile = await convertImageToJpeg(file);
        } catch {
          // Browsers that cannot decode this file (e.g. HEIC outside Safari)
          // upload the original bytes; the backend can decode HEIC/HEIF.
          uploadFile = file;
        }
      }
      if (uploadFile.size > MAX_CHAT_IMAGE_FILE_BYTES) {
        toast.show('图片不能超过 10 MB。', { type: 'error' });
        continue;
      }

      const attachment = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: file.name,
        previewUrl: URL.createObjectURL(uploadFile),
        status: 'uploading',
        imageId: null,
        imageUrl: null,
      };
      imagePreviewUrlsRef.current.add(attachment.previewUrl);
      setImageAttachments((previous) => [...previous, attachment]);

      const controller = new AbortController();
      imageUploadControllersRef.current.add(controller);
      try {
        const formData = new FormData();
        formData.append('image', uploadFile);
        const result = await fetchJson('/api/chat/images', {
          token: sessionToken,
          signal: controller.signal,
          method: 'POST',
          body: formData,
        });
        if (typeof result?.image_id !== 'string' || !result.image_id.trim()) {
          throw new Error('上传响应中缺少图片编号。');
        }
        setImageAttachments((previous) => previous.map((item) => (
          item.id === attachment.id
            ? { ...item, status: 'uploaded', imageId: result.image_id, imageUrl: result.image_url }
            : item
        )));
      } catch (error) {
        if (!controller.signal.aborted) {
          setImageAttachments((previous) => previous.map((item) => (
            item.id === attachment.id ? { ...item, status: 'failed' } : item
          )));
          toast.show(`图片上传失败: ${localizedChatImageUploadError(error.message)}`, { type: 'error' });
        }
      } finally {
        imageUploadControllersRef.current.delete(controller);
      }
    }
  }, [sessionToken, toast]);

  const handleImageFilesSelected = (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    void addChatImageFiles(files, { source: 'picker' });
  };

  useEffect(() => {
    const resetDragState = () => {
      dragEntryDepthRef.current = 0;
      setIsFileDragActive(false);
    };

    const handleDragEnter = (event) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragEntryDepthRef.current += 1;
      setIsFileDragActive(true);
    };

    const handleDragOver = (event) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    };

    const handleDragLeave = (event) => {
      if (dragEntryDepthRef.current === 0) return;
      if (
        event.clientX <= 0
        || event.clientY <= 0
        || event.clientX >= window.innerWidth
        || event.clientY >= window.innerHeight
      ) {
        resetDragState();
        return;
      }
      dragEntryDepthRef.current = Math.max(0, dragEntryDepthRef.current - 1);
      if (dragEntryDepthRef.current === 0) {
        setIsFileDragActive(false);
      }
    };

    const handleDrop = (event) => {
      if (!dataTransferHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      resetDragState();
      const files = Array.from(event.dataTransfer?.files || []);
      if (files.length === 0) return;
      void addChatImageFiles(files, { source: 'drop' });
    };

    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);
    window.addEventListener('dragend', resetDragState);
    window.addEventListener('blur', resetDragState);
    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
      window.removeEventListener('dragend', resetDragState);
      window.removeEventListener('blur', resetDragState);
    };
  }, [addChatImageFiles]);

  useEffect(() => {
    const handlePaste = (event) => {
      const files = getClipboardImageFiles(event.clipboardData);
      if (files.length === 0) return;
      const target = event.target;
      if (target instanceof Element && target !== textareaRef.current) {
        if (target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) {
          return;
        }
        if (target.closest('.modal, [role="dialog"], [aria-modal="true"]')) {
          return;
        }
      }
      event.preventDefault();
      void addChatImageFiles(files, { source: 'paste' });
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [addChatImageFiles]);

  const removeImageAttachment = (attachmentId) => {
    setImageAttachments((previous) => previous.filter((item) => item.id !== attachmentId));
  };

  const handleKeyDown = (event) => {
    if (event.key === 'Enter' && !isMobile && !event.shiftKey) {
      event.preventDefault();
      handleSubmit(event);
    }
  };

  return (
    <>
    {/* Input Area (no form) */}
    <form
      onSubmit={handleSubmit}
      style={{
        paddingTop: '0.8rem',
        paddingLeft: '1.2rem',
        paddingRight: '1.2rem',
        paddingBottom: isMobile
          ? 'calc(0.8rem + env(safe-area-inset-bottom, 0px))'
          : '0.8rem',
        ...chromeSurface,
        flexShrink: 0
      }}
    >
      <div style={chatContentRailStyle}>
        {userBanType === 'full_ban' && (
          <BanBanner banUntil={userBanUntil} />
        )}
        {(creditLocked || previewLimits) && (
          <CreditLockedBanner creditLimits={previewLimits || creditLimits} />
        )}
        <div
          style={{
            width: '100%',
            display: 'flex',
            gap: '0.64rem',
            alignItems: isMultiline ? 'flex-start' : 'center',
          }}
        >
          <ChatContextUsageIndicator
            chatState={chatState}
            advancedChatConfig={advancedChatConfig}
          />

          {/* One painted surface holds both layers: the field and its actions.
              A one-line field overlays the buttons on its right; once the text
              wraps, the buttons drop to a quiet tool row below it, inside the
              same border with no divider between the layers. */}
          <div
            className={`chat-composer${isMultiline ? ' chat-composer--multiline' : ''}${isFileDragActive ? (imageUploadDisabled ? ' chat-composer--drag-blocked' : ' chat-composer--drag-over') : ''}`}
            style={{ flex: 1, minWidth: 0 }}
          >
            {imageAttachments.length > 0 && (
              <div
                className="chat-composer-image-previews"
                role="list"
                aria-label="已选择的图片"
                aria-live="polite"
              >
                {imageAttachments.map((attachment) => (
                  <div
                    className="chat-composer-image-preview"
                    key={attachment.id}
                    role="listitem"
                    title={attachment.name}
                  >
                    <ImagePreview
                      src={attachment.previewUrl}
                      alt={`${attachment.name}的预览`}
                    />
                    <span className={`chat-composer-image-status chat-composer-image-status--${attachment.status}`}>
                      {attachment.status === 'uploading' ? '正在上传…' : attachment.status === 'uploaded' ? '上传完成' : '上传失败'}
                    </span>
                    <button
                      type="button"
                      className="chat-composer-image-remove"
                      onClick={() => removeImageAttachment(attachment.id)}
                      disabled={attachment.status === 'uploading'}
                      aria-label={`移除${attachment.name}`}
                    >
                      <i className="bi bi-x" aria-hidden="true"></i>
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              className="chat-composer-input"
              style={{
                minHeight: `${CHAT_INPUT_BASE_HEIGHT}px`,
                maxHeight: `${CHAT_INPUT_MAX_HEIGHT}px`,
                paddingTop: '0.6rem',
                paddingBottom: isMultiline ? '0.35rem' : '0.6rem',
                paddingLeft: '0.96rem',
                paddingRight: isMultiline ? '0.96rem' : inlinePaddingRight,
              }}
              placeholder={'输入您的消息...'}
              value={input}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              disabled={creditLocked}
              rows={1}
            />
            <div className="chat-composer-toolbar">
              {isRecording && (
                <span className="chat-composer-wave" role="status" aria-label="正在录音">
                  {waveformSamples.slice(-WAVE_BAR_COUNT).map((sample, index) => (
                    <span
                      key={index}
                      style={{
                        transform: `scaleY(${Math.max(0.04, sample * WAVE_BAR_SHAPES[index % WAVE_BAR_SHAPES.length])})`,
                      }}
                    />
                  ))}
                </span>
              )}
              <ChatVoiceButton
                isRecording={isRecording}
                isTranscribing={isTranscribing}
                disabled={isTranscribing || creditLocked}
                onClick={handleVoiceToggle}
              />
              <button
                type="button"
                className="chat-composer-image-button"
                onClick={() => imageInputRef.current?.click()}
                disabled={imageUploadDisabled}
                title="添加图片"
                aria-label="添加图片"
              >
                <i className="bi bi-image" aria-hidden="true"></i>
              </button>
              <input
                ref={imageInputRef}
                type="file"
                accept={CHAT_IMAGE_ACCEPT}
                multiple
                onChange={handleImageFilesSelected}
                aria-label="添加图片"
                hidden
              />
              <ChatSendButton
                isStreaming={isStreaming}
                sending={sending}
                disabled={sending || creditLocked}
                onAbort={onAbort}
              />
            </div>
          </div>
        </div>
        <div
          style={{
            width: '100%',
            marginTop: '0.35rem',
            textAlign: 'center',
            fontSize: '0.75rem',
            lineHeight: 1.4,
            color: '#9aa0a6',
          }}
        >
          内容由AI生成，仅供参考，不构成专业建议。
        </div>
      </div>
    </form>
    {isFileDragActive && typeof document !== 'undefined' && createPortal(
      <div
        className={`chat-image-drop-overlay${imageUploadDisabled ? ' chat-image-drop-overlay--blocked' : ''}`}
        role="status"
        aria-live="polite"
      >
        <div className="chat-image-drop-card">
          <span className="chat-image-drop-icon" aria-hidden="true">
            <i className={`bi ${imageUploadDisabled ? 'bi-lock' : 'bi-image'}`}></i>
          </span>
          <div className="chat-image-drop-title">
            {imageUploadDisabled ? '当前无法添加图片' : '松开放置图片'}
          </div>
          <div className="chat-image-drop-hint">
            {imageUploadDisabled ? '请稍后再试。' : CHAT_IMAGE_DROP_HINT}
          </div>
        </div>
      </div>,
      document.body,
    )}
    </>
  );
});

export default ChatInputBar;
