import React, { useCallback, useEffect, useMemo, useState, useContext, useRef } from 'react';
import { useNavigate, useSearchParams, useOutletContext } from 'react-router';
import MarkdownMessage from '../components/MarkdownMessage';
import { buildSystemMessage } from '../utils/systemTemplate';
import { AuthContext } from '../components/AuthProvider';
import CharacterSidebar from '../components/CharacterSidebar';
import PageWrapper from '../components/PageWrapper';
import SidebarToggleButton from '../components/chat/SidebarToggleButton';
import ChatConversationArea from '../components/chat/ChatConversationArea';
import ChatModals from '../components/chat/ChatModals';
import ChatImportOverlay from '../components/chat/ChatImportOverlay';
import './ChatPage.css';
import ShareScreenshotDialog from '../components/share/ShareScreenshotDialog';
import ShareCharacterDialog from '../components/share/ShareCharacterDialog';
import { useToast } from '../components/ToastProvider';
import {
  normalizeChatEntry,
  ensureMessageIds,
  MAX_PINNED_MEMORIES,
} from '../utils/chatHelpers';
import {
  DEFAULT_ADVANCED_CHAT_CONFIG,
} from '../utils/chatPageConstants';
import {
  getTokenLimits,
  normalizeTokenTierValue,
  normalizeChatModel,
} from '../utils/chatConfigHelpers';
import {
  clampGenerationParam,
  clampOptionalInteger,
  isGenerationParamSet,
} from '../utils/generationParams';
import {
  getSelectedWallpaper,
  getCharacterDefaultWallpaperId,
  resolveConfigWallpaperId,
  CUSTOM_UPLOAD_WALLPAPER_ID,
  CHARACTER_UPLOAD_WALLPAPER_ID,
  CHARACTER_PICTURE_WALLPAPER_ID,
} from '../utils/chatMessages';
import { getChatDraftStorageKeys } from '../utils/chatDraftStorage';
import { toChatHistoryMetadata } from '../utils/chatHistoryMetadata';
import { selectChatHistoryForMode } from '../utils/chatHistorySelection';
import { useCreditAndChatLimits } from '../hooks/useCreditAndChatLimits';
import { usePinnedMemories } from '../hooks/usePinnedMemories';
import { useChatHistoryPaging } from '../hooks/useChatHistoryPaging';
import { useIsMobile } from '../hooks/useIsMobile';
import { useChatSettingsHint } from '../hooks/useChatSettingsHint';
import { useChatSend } from '../hooks/useChatSend';
import { useMessageEditing } from '../hooks/useMessageEditing';
import { useChatInitialization } from '../hooks/useChatInitialization';
import { useChatHistoryActions } from '../hooks/useChatHistoryActions';
import { useLikeEntity } from '../hooks/useLikeEntity';
import { createChatRuntimeStore } from '../hooks/useChatRuntimeState';
import { NAV_WIDTH, SIDEBAR_WIDTH, CHAT_CONTENT_PADDING } from '../constants/layout';

// Resolves after the browser has painted the next commit: messages loaded on
// demand only reach the DOM on the render that follows the fetch.
const waitForNextPaint = () => new Promise((resolve) => {
  window.requestAnimationFrame(() => window.requestAnimationFrame(resolve));
});

export default function ChatPage() {
  const { characterSidebarVisible, onToggleCharacterSidebar } = useOutletContext();
  const { userData, setUserData, sessionToken, refreshUserData, loading } = useContext(AuthContext);
  const isProUser = !!userData?.is_pro;
  const toast = useToast();
  const [searchParams] = useSearchParams();
  const [likes, setLikes] = useState(0);
  const chatStateRef = useRef(null);
  if (!chatStateRef.current) {
    chatStateRef.current = createChatRuntimeStore();
  }
  const chatState = chatStateRef.current;
  const setMessages = useCallback(
    (update) => chatState.setMessages(update),
    [chatState],
  );
  const setServerContextWindowUsage = useCallback(
    (update) => chatState.set('serverContextWindowUsage', update),
    [chatState],
  );
  const inputRef = useRef('');
  const inputSetterRef = useRef(null);
  const setInput = useCallback((nextInput) => {
    const value = typeof nextInput === 'function' ? nextInput(inputRef.current) : nextInput;
    inputRef.current = value;
    inputSetterRef.current?.(value);
  }, []);
  const [wallpaper, setWallpaper] = useState({ id: 'none', url: null });
  const [characterBackground, setCharacterBackground] = useState(null);
  // Non-null while a JSONL import is in flight; the overlay blocks the chat UI.
  const [chatImportProgress, setChatImportProgress] = useState(null);
  const abortControllerRef = useRef(null);
  // Set once the send hook is created; lets the unmount cleanup stop an
  // in-flight generation the same way the stop button does.
  const abortChatTurnRef = useRef(null);
  const [creditLimits, setCreditLimits] = useState(null);
  const { hasLiked, setHasLiked, likeEntity, unlikeEntity } = useLikeEntity({ sessionToken, setLikes });
  const [showChatHistory, setShowChatHistory] = useState(false);
  const [showShareScreenshot, setShowShareScreenshot] = useState(false);
  const [selectedMessagesForShare, setSelectedMessagesForShare] = useState([]);
  const [showShareCharacter, setShowShareCharacter] = useState(false);
  const selectedChatRef = useRef(null);
  const [selectedChat, setSelectedChatState] = useState(null);
  const setSelectedChat = useCallback((update) => {
    const previous = selectedChatRef.current;
    const next = typeof update === 'function' ? update(previous) : update;
    if (Object.is(previous, next)) return;
    selectedChatRef.current = next;
    setSelectedChatState(next);
  }, []);
  const updateSelectedChatRef = useCallback((update) => {
    const previous = selectedChatRef.current;
    const next = typeof update === 'function' ? update(previous) : update;
    selectedChatRef.current = next;
    return next;
  }, []);
  const [editingChatId, setEditingChatId] = useState(null);
  const editingMessageIdRef = useRef(null);
  const editingMessageIdSetterRef = useRef(null);
  const setEditingMessageId = useCallback((nextValue) => {
    const value = typeof nextValue === 'function'
      ? nextValue(editingMessageIdRef.current)
      : nextValue;
    editingMessageIdRef.current = value;
    editingMessageIdSetterRef.current?.(value);
  }, []);
  // The draft lives inside the editing bubble (same pattern as the input box):
  // the page only keeps the current value in a ref so keystrokes never render
  // the page, and actions that need the text (save) read it from there.
  const editingMessageTextRef = useRef('');
  const editingMessageTextSetterRef = useRef(null);
  const setEditingMessageText = useCallback((nextValue) => {
    const value = typeof nextValue === 'function'
      ? nextValue(editingMessageTextRef.current)
      : nextValue;
    const text = typeof value === 'string' ? value : '';
    editingMessageTextRef.current = text;
    editingMessageTextSetterRef.current?.(text);
  }, []);
  const branchSelectionPendingRef = useRef(false);
  const branchSelectionPendingSetterRef = useRef(null);
  const setBranchSelectionPending = useCallback((nextValue) => {
    const value = typeof nextValue === 'function'
      ? nextValue(branchSelectionPendingRef.current)
      : nextValue;
    branchSelectionPendingRef.current = !!value;
    branchSelectionPendingSetterRef.current?.(!!value);
  }, []);
  const [newTitle, setNewTitle] = useState('');
  const [menuOpenId, setMenuOpenId] = useState(null);

  // Ref for messages container to enable auto-scrolling
  const messagesEndRef = useRef(null);
  const revealMessageRef = useRef(null);
  // Reserved chat_id for a brand-new chat whose opening greeting is still
  // streaming. Lets a message sent mid-greeting reuse the same chat instead
  // of minting a second (orphaned) chat_id on the backend.
  const pendingChatIdRef = useRef(null);

  const [selectedPersona, setSelectedPersona] = useState(null);
  const [selectedScene, setSelectedScene] = useState(null);
  const [selectedCharacter, setSelectedCharacter] = useState(null);

  const applyCharacterBackground = (bgConfig, character, configuredWallpaperId) => {
    setCharacterBackground(bgConfig || null);
    // Saved chat config wins; missing/invalid values (including session-only
    // uploads) fall back to the character's creator background or plain.
    const wallpaperId = resolveConfigWallpaperId(configuredWallpaperId, bgConfig, character);
    const apiBase = window.API_BASE_URL.replace(/\/$/, '');
    const toAssetUrl = (path) => `${apiBase}/${String(path).replace(/\\/g, '/').replace(/^\//, '')}`;
    if (wallpaperId === CHARACTER_UPLOAD_WALLPAPER_ID && bgConfig?.url) {
      setWallpaper({ id: wallpaperId, url: toAssetUrl(bgConfig.url) });
      return;
    }
    if (wallpaperId === CHARACTER_PICTURE_WALLPAPER_ID && character?.picture) {
      setWallpaper({ id: wallpaperId, url: toAssetUrl(character.picture) });
      return;
    }
    setWallpaper({ id: wallpaperId, url: null });
  };

  const normalizeAdvancedChatConfig = (character) => {
    if (!character) return { ...DEFAULT_ADVANCED_CHAT_CONFIG };
    const model = normalizeChatModel(character.model);
    const tokenLimits = getTokenLimits(model);
    // A null generation parameter means "use the model's own default", so it is
    // carried through untouched instead of being replaced by a fallback number.
    return {
      model,
      temperature: clampGenerationParam(model, 'temperature', character.temperature),
      top_p: clampGenerationParam(model, 'top_p', character.top_p),
      max_tokens: isGenerationParamSet(character.max_tokens)
        ? normalizeTokenTierValue(model, clampOptionalInteger(character.max_tokens, tokenLimits.min, tokenLimits.max))
        : null,
      presence_penalty: clampGenerationParam(model, 'presence_penalty', character.presence_penalty),
      frequency_penalty: clampGenerationParam(model, 'frequency_penalty', character.frequency_penalty),
      interface_preference: character.interface_preference === 'clean' ? 'clean' : 'bubbles',
      // Defaults to on, so anything other than an explicit `false` (null from an
      // older API response, undefined from a stale draft) means enabled.
      time_awareness: character.time_awareness !== false,
      wallpaper: getCharacterDefaultWallpaperId(character.background, character),
    };
  };
  const [advancedChatConfig, setAdvancedChatConfig] = useState(DEFAULT_ADVANCED_CHAT_CONFIG);
  const configSaveQueueRef = useRef(Promise.resolve());

  const [characterModal, setCharacterModal] = useState({ show: false });
  const [personaModal, setPersonaModal] = useState({ show: false });
  const [initModal, setInitModal] = useState(false);

  // Mobile breakpoint tracking + the one-off mobile "chat settings" hint.
  const isMobile = useIsMobile();
  const { showChatSettingsHint, hideChatSettingsHint } = useChatSettingsHint(isMobile);

  useEffect(() => {
    return () => {
      abortChatTurnRef.current?.();
    };
  }, []);

  const [characterId, setCharacterId] = useState(searchParams.get('character'));
  const [sceneId, setSceneId] = useState(searchParams.get('scene'));
  const draftKeys = getChatDraftStorageKeys({
    userId: userData?.id,
    chatId: selectedChat?.chat_id,
    characterId: selectedChat?.character_id || characterId || searchParams.get('character') || selectedCharacter?.id,
    sceneId: selectedChat?.scene_id || sceneId || searchParams.get('scene') || selectedScene?.id,
    personaId: selectedChat?.persona_id || selectedPersona?.id,
  });

  const selectedWallpaper = useMemo(() => getSelectedWallpaper(wallpaper), [wallpaper]);

  useEffect(() => {
    if (!userData) return;

    applyCreditLimits({
      plan: userData.is_pro ? 'pro' : 'free',
      cap_scope: userData.credit_cap_scope,
      credit_cap: userData.credit_cap,
      used_credits: Number(userData.used_credits || 0),
      remaining_credits: userData.remaining_credits,
      cap_reached: !!userData.credit_cap_reached,
      daily_credit_usage: Number(userData.daily_credit_usage || 0),
      monthly_credit_usage: Number(userData.monthly_credit_usage || 0),
      monthly_cap_reached: !!userData.monthly_cap_reached,
      broke: !!userData.broke,
      free_daily_cap_reached: !!userData.free_daily_cap_reached,
      next_free_daily_reset_at: userData.next_free_daily_reset_at,
      free_daily_credit_cap: Number(userData.free_daily_credit_cap || 0),
      free_credit_balance: userData.free_credit_balance ?? null,
      free_credit_max_accumulation: Number(userData.free_credit_max_accumulation ?? userData.free_daily_credit_cap ?? 0),
      free_credit_refill_amount: Number(userData.free_credit_refill_amount || 0),
      free_credit_refill_interval_seconds: Number(userData.free_credit_refill_interval_seconds || 0),
      next_free_credit_refill_at: userData.next_free_credit_refill_at ?? null,
      free_credit_full: !!userData.free_credit_full,
      pro_monthly_credit_cap: Number(userData.pro_monthly_credit_cap || 0),
      reset_at: userData.credit_reset_at,
      is_limited: userData.credit_cap !== null,
      purchased_credit_balance: userData.purchased_credit_balance ?? 0,
    });
  }, [
    userData?.purchased_credit_balance,
    userData?.daily_credit_usage,
    userData?.monthly_credit_usage,
    userData?.credit_reset_at,
    userData?.free_credit_balance,
    userData?.next_free_credit_refill_at,
  ]);

  // Scroll to bottom when the keyboard appears/disappears on mobile.
  // Keyboard detection/repositioning is centralized in Layout.jsx, which
  // dispatches a single 'layout-keyboard-adjusted' event after its DOM write.
  // We only respond here by re-anchoring the latest message.
  useEffect(() => {
    const scrollToBottom = () => {
      // Use requestAnimationFrame to run after Layout's height/position write
      requestAnimationFrame(() => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'instant', block: 'end' });
      });
    };

    window.addEventListener('layout-keyboard-adjusted', scrollToBottom);
    return () => window.removeEventListener('layout-keyboard-adjusted', scrollToBottom);
  }, []);

  const navigate = useNavigate();
  const initialized = useRef(false);
  const isNewChat = useRef(true);

  const {
    applyChatLimits: applyChatLimitsToast,
    applyCreditLimits: applyCreditLimitsToast,
  } = useCreditAndChatLimits();

  const applyChatLimits = (limits) => {
    if (!limits) return;
    applyChatLimitsToast(limits);
  };

  const applyCreditLimits = (limits) => {
    if (!limits) return;
    setCreditLimits(limits);
    applyCreditLimitsToast(limits);
  };

  const buildSystemPromptMessage = useCallback((character = selectedCharacter, scene = selectedScene, persona = selectedPersona) => ({
    role: 'system',
    content: buildSystemMessage(
      character?.name || '',
      character?.description || '',
      character?.example_messages || '',
      persona?.description || null,
      persona?.name || null,
      scene?.description || null,
      scene?.name || null,
      userData?.name || null
    )
  }), [selectedCharacter, selectedScene, selectedPersona, userData?.name]);

  const buildDisplayMessagesForChat = useCallback((chatEntry, character = selectedCharacter, scene = selectedScene, persona = selectedPersona) => {
    const normalizedChat = normalizeChatEntry(chatEntry);
    if (!normalizedChat) return [];
    const sys = buildSystemPromptMessage(character, scene, persona);
    const branchMessages = Array.isArray(normalizedChat.messages) ? normalizedChat.messages : [];
    const nonSystemMessages = branchMessages.filter((m) => m?.role !== 'system');
    return ensureMessageIds([sys, ...nonSystemMessages]);
  }, [buildSystemPromptMessage]);

  const upsertChatHistoryEntryLocally = useCallback((rawChatEntry, { selectChat = true } = {}) => {
    const nextChatEntry = normalizeChatEntry(rawChatEntry);
    if (!nextChatEntry) return null;

    if (selectChat) {
      setSelectedChat(nextChatEntry);
    }

    const nextChatMetadata = toChatHistoryMetadata(nextChatEntry);
    setUserData((prev) => {
      if (!prev) return prev;
      const previousHistory = Array.isArray(prev.chat_history) ? prev.chat_history : [];
      const filtered = previousHistory.filter((entry) => entry?.chat_id !== nextChatEntry.chat_id);
      return {
        ...prev,
        chat_history: [nextChatMetadata, ...filtered],
      };
    });

    return nextChatEntry;
  }, [setSelectedChat, setUserData]);

  const syncChatEntryAfterTurn = ({
    metadata,
    messages: turnMessages,
    assistantMessage,
  }) => {
    const branchMetadata = metadata?.branch;
    if (!metadata?.chat_id || !branchMetadata?.branch_id) return;

    const currentChat = selectedChatRef.current;
    const activeChat = currentChat?.chat_id === metadata.chat_id
      ? currentChat
      : null;
    const existingEntry = normalizeChatEntry(activeChat || {
      ...metadata,
      branches: [{ ...branchMetadata, messages: [] }],
    });
    const savedMessages = (Array.isArray(turnMessages) ? turnMessages : []).filter((message) => (
      message?.role === 'user' || message?.role === 'assistant'
    ));
    const branchMessages = [...savedMessages, assistantMessage];
    let branchUpdated = false;
    const branches = existingEntry.branches.map((branch) => {
      if (branch.branch_id !== branchMetadata.branch_id) return branch;
      branchUpdated = true;
      // A turn appends at the tail, so the scrollback cursor of an existing
      // branch does not move; spreading `branch` first keeps it.
      return { ...branch, ...branchMetadata, messages: branchMessages };
    });
    if (!branchUpdated) {
      // A fresh branch inherits the stored prefix, which is longer than the tail
      // window the client sent: `message_count` from the server counts it, so the
      // difference is what still has to be fetched before rendering from the top.
      const branchMessageCount = Number.isFinite(branchMetadata.message_count)
        ? branchMetadata.message_count
        : branchMessages.length;
      const oldestSeq = Math.max(0, branchMessageCount - branchMessages.length);
      branches.push({
        ...branchMetadata,
        messages: branchMessages,
        oldest_seq: oldestSeq,
        has_more: oldestSeq > 0,
      });
    }

    upsertChatHistoryEntryLocally({
      ...existingEntry,
      ...metadata,
      branches,
      active_branch_id: metadata.active_branch_id,
    });
  };

  const persistUserCharacterConfig = useCallback((configSnapshot) => {
    if (!characterId || !sessionToken) return Promise.resolve(false);
    // Serialize saves so rapid wallpaper clicks can't land out of order.
    const saveTask = configSaveQueueRef.current.then(async () => {
      try {
        const persistedWallpaper = resolveConfigWallpaperId(
          configSnapshot?.wallpaper,
          characterBackground,
          selectedCharacter,
        );
        const res = await fetch(`${window.API_BASE_URL}/api/user-character-config/${characterId}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': sessionToken,
          },
          body: JSON.stringify({ ...configSnapshot, wallpaper: persistedWallpaper }),
        });
        if (!res.ok) throw new Error('Failed to save config');
        toast.show('配置已保存', { type: 'success' });
        return true;
      } catch (err) {
        console.error('Error saving user config:', err);
        toast.show('配置保存失败，请重试。', { type: 'error' });
        return false;
      }
    });
    configSaveQueueRef.current = saveTask.catch(() => false);
    return saveTask;
  }, [characterBackground, selectedCharacter, characterId, sessionToken, toast]);

  const saveUserCharacterConfig = useCallback((configSnapshot = advancedChatConfig) => (
    persistUserCharacterConfig(configSnapshot)
  ), [advancedChatConfig, persistUserCharacterConfig]);

  const {
    handleTogglePin,
    handleAddManualMemory,
    handleUpdateMemory,
    handleRemoveManualMemory,
  } = usePinnedMemories({
    selectedChatRef,
    updateSelectedChatRef,
    chatState,
    sessionToken,
  });

  const { loadOlderMessages, ensureMessageLoaded, hasOlderMessages } = useChatHistoryPaging({
    sessionToken,
    selectedChatRef,
    selectedChat,
    setSelectedChat,
    chatState,
    toast,
  });

  const jumpToMessage = useCallback(async (messageId) => {
    if (!messageId) return;
    // Pinned memories can sit above the loaded window: page back until the
    // message is part of the transcript before scrolling to it.
    const loaded = await ensureMessageLoaded(messageId);
    if (loaded) await waitForNextPaint();
    let target = loaded ? document.getElementById(`message-${messageId}`) : null;
    if (loaded && !target) {
      // Loaded but outside the rendered window: ask the list to widen it.
      revealMessageRef.current?.(messageId);
      await waitForNextPaint();
      target = document.getElementById(`message-${messageId}`);
    }
    if (!target) {
      toast.show('该消息尚未加载，请先加载更早的消息。', { type: 'info' });
      return;
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.style.transition = 'box-shadow 0.2s ease';
    target.style.boxShadow = '0 0 0 2px rgba(24,25,26,0.25)';
    window.setTimeout(() => {
      target.style.boxShadow = 'none';
    }, 1100);
  }, [ensureMessageLoaded, toast]);

  // ---- Streaming send pipeline ----
  // Owns the abort controller, the SSE reader and the generation-token guard
  // that discards events from superseded turns.
  const {
    sendChatTurn: sendChatTurnImplementation,
    handleSend: handleSendImplementation,
    abortChatTurn: abortChatTurnImplementation,
  } = useChatSend({
    sessionToken,
    toast,
    refreshUserData,
    chatState,
    inputRef,
    setInput,
    draftStorageKey: draftKeys.activeKey,
    selectedChatRef,
    selectedCharacter,
    selectedScene,
    selectedPersona,
    characterId,
    advancedChatConfig,
    creditLimits,
    abortControllerRef,
    pendingChatIdRef,
    applyChatLimits,
    applyCreditLimits,
    syncChatEntryAfterTurn,
  });

  const sendChatTurnRef = useRef(sendChatTurnImplementation);
  sendChatTurnRef.current = sendChatTurnImplementation;
  const sendChatTurn = useCallback((options) => sendChatTurnRef.current(options), []);
  const handleSendRef = useRef(handleSendImplementation);
  handleSendRef.current = handleSendImplementation;
  const handleSendMessage = useCallback(
    (event, imageIds, imageUrls) => handleSendRef.current(event, imageIds, imageUrls),
    [],
  );

  abortChatTurnRef.current = abortChatTurnImplementation;
  // Aborting the fetch closes the stream, which is what makes the server stop
  // generating and keep the partial reply.
  const handleAbortSend = useCallback(() => {
    abortChatTurnRef.current?.();
  }, []);

  // ---- Message editing, forking and branch switching ----
  const {
    handleStartEditingMessage,
    handleCancelEditingMessage,
    handleResendMessage,
    handleSaveEditedMessage,
    handleSelectBranch,
    handleCopyMessage,
  } = useMessageEditing({
    chatState,
    selectedChatRef,
    updateSelectedChatRef,
    selectedCharacter,
    sessionToken,
    toast,
    editingMessageIdRef,
    editingMessageTextRef,
    setEditingMessageId,
    setEditingMessageText,
    branchSelectionPendingRef,
    setBranchSelectionPending,
    sendChatTurn,
    buildDisplayMessagesForChat,
  });

  // ---- Entry / greeting / chat loading ----
  const {
    initLoading,
    advancedChatConfirm,
    initializeChat,
    loadChat,
    handleNewChat,
    handleAdvancedChatConfirm,
    handleAdvancedChatExit,
    startChatFromSceneSelection,
  } = useChatInitialization({
    searchParams,
    navigate,
    loading,
    sessionToken,
    userData,
    characterId,
    setCharacterId,
    sceneId,
    setSceneId,
    selectedCharacter,
    setSelectedCharacter,
    selectedScene,
    setSelectedScene,
    selectedPersona,
    setSelectedPersona,
    setSelectedChat,
    setMessages,
    setInput,
    setServerContextWindowUsage,
    setLikes,
    setHasLiked,
    setAdvancedChatConfig,
    normalizeAdvancedChatConfig,
    applyCharacterBackground,
    isProUser,
    setInitModal,
    setShowChatHistory,
    setEditingMessageId,
    setEditingMessageText,
    isNewChat,
    initialized,
    pendingChatIdRef,
    sendChatTurn,
    buildSystemPromptMessage,
    buildDisplayMessagesForChat,
    upsertChatHistoryEntryLocally,
    toast,
  });

  const handleImportChat = useCallback(async (file) => {
    if (!file.name.toLowerCase().endsWith('.jsonl')) {
      toast.show('仅支持导入 .jsonl 格式的对话文件。', { type: 'error' });
      return;
    }

    if (!selectedCharacter?.id || !sessionToken) {
      toast.show('请先选择角色后再导入对话。', { type: 'error' });
      return;
    }

    if (chatImportProgress) {
      return;
    }

    setChatImportProgress({ fileName: file.name });
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('character_id', String(selectedCharacter.id));

      const response = await fetch(`${window.API_BASE_URL}/api/chat/import`, {
        method: 'POST',
        headers: { Authorization: sessionToken },
        body: formData,
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.detail || result.error || '导入对话失败，请检查 JSONL 文件后重试。');
      }

      const importedChat = normalizeChatEntry(result);
      if (!importedChat) {
        throw new Error('导入成功，但服务器返回的对话数据无效。');
      }

      const activeChat = upsertChatHistoryEntryLocally(importedChat);
      setMessages(buildDisplayMessagesForChat(activeChat, selectedCharacter, null, null));
      pendingChatIdRef.current = null;
      isNewChat.current = false;
      setShowChatHistory(true);
      toast.show('对话导入成功。', { type: 'success' });
    } catch (error) {
      console.error('Error importing chat:', error);
      // fetch() rejects with a bare TypeError when the connection dies mid-upload
      // (a proxy body-size rejection, a dropped network). "Failed to fetch" tells
      // the user nothing, so say what they can actually act on.
      const message = error instanceof TypeError
        ? '导入请求未收到响应，请检查网络连接，并确认文件不超过 25 MB。'
        : (error.message || '导入对话失败，请重试。');
      toast.show(message, { type: 'error' });
    } finally {
      setChatImportProgress(null);
    }
  }, [
    buildDisplayMessagesForChat,
    chatImportProgress,
    isNewChat,
    pendingChatIdRef,
    selectedCharacter,
    sessionToken,
    setMessages,
    setShowChatHistory,
    toast,
    upsertChatHistoryEntryLocally,
  ]);

  // ---- Chat history actions (rename / delete + confirm modal state) ----
  // Deleting the active chat falls back to the newest remaining chat of the
  // same 对话历史 group (same set the sidebar lists) rather than starting a new
  // one, which would immediately recreate a deleted row.
  const getFallbackChatAfterDelete = useCallback((deletedChatId) => {
    return selectChatHistoryForMode(userData?.chat_history, {
      selectedCharacter,
      selectedScene,
      characterId,
    }).find((chat) => chat.chat_id !== deletedChatId) || null;
  }, [userData?.chat_history, selectedCharacter, selectedScene, characterId]);

  const {
    confirmModal,
    setConfirmModal,
    handleRename,
    handleDelete,
    handleDeleteConfirmed,
  } = useChatHistoryActions({
    sessionToken,
    setUserData,
    selectedChatRef,
    setSelectedChat,
    handleNewChat,
    loadChat,
    getFallbackChat: getFallbackChatAfterDelete,
    newTitle,
    setNewTitle,
    editingChatId,
    setEditingChatId,
  });

  // Message bodies are rendered by the shared markdown renderer, which the
  // share card uses too — see `components/MarkdownMessage.jsx`. Keeping the
  // `(text, role)` signature means the memoized `MessageBubble` prop is passed
  // exactly as before.
  const renderMessageContent = useCallback(
    (text, role) => <MarkdownMessage content={text} role={role} enableImagePreview />,
    [],
  );
  const handleShareSelection = useCallback((selectedMessages) => {
    setSelectedMessagesForShare(selectedMessages);
    setShowShareScreenshot(true);
  }, []);

  const activeChatBranches = useMemo(() => normalizeChatEntry(selectedChat)?.branches || [], [selectedChat]);

  // Pinned memories live in the branch payload and may sit far above the loaded
  // window, so they are mirrored into the runtime store for the memory manager.
  // The branch payload is frequently swapped through `selectedChatRef` without a
  // page render (branch switch, fork), so the mirror also follows the transcript.
  useEffect(() => {
    const syncPinnedMessages = () => {
      const normalized = normalizeChatEntry(selectedChatRef.current);
      const branch = normalized
        ? normalized.branches.find(
          (candidate) => candidate.branch_id === normalized.active_branch_id,
        ) || normalized.branches[0] || null
        : null;
      const nextPinnedMessages = (branch?.pinned_messages || []).slice(0, MAX_PINNED_MEMORIES);
      const currentPinnedMessages = chatState.get('storedPinnedMessages');
      const pinnedUnchanged = Array.isArray(currentPinnedMessages)
        && currentPinnedMessages.length === nextPinnedMessages.length
        && nextPinnedMessages.every((message, index) => (
          message?.message_id === currentPinnedMessages[index]?.message_id
          && message?.content === currentPinnedMessages[index]?.content
          && !!message?.is_pinned === !!currentPinnedMessages[index]?.is_pinned
          && !!message?.is_memory_edited === !!currentPinnedMessages[index]?.is_memory_edited
        ));
      if (!pinnedUnchanged) {
        chatState.set('storedPinnedMessages', nextPinnedMessages);
      }

      const nextManualMemories = branch?.manual_memories || [];
      const currentManualMemories = chatState.get('storedManualMemories');
      const manualUnchanged = Array.isArray(currentManualMemories)
        && currentManualMemories.length === nextManualMemories.length
        && nextManualMemories.every((memory, index) => (
          memory?.memory_id === currentManualMemories[index]?.memory_id
          && memory?.content === currentManualMemories[index]?.content
          && memory?.updated_at === currentManualMemories[index]?.updated_at
        ));
      if (!manualUnchanged) {
        chatState.set('storedManualMemories', nextManualMemories);
      }
    };

    syncPinnedMessages();
    return chatState.subscribe('messages', syncPinnedMessages);
  }, [chatState, selectedChat]);

  // Centered content rail — keeps messages, avatars and input fixed-width and centered
  // regardless of sidebar toggle state. Baseline when both sidebars are open:
  // left nav + character sidebar + message area side-padding on each side.
  const chatContentRailStyle = useMemo(() => ({
    width: '100%',
    maxWidth: isMobile
      ? '100%'
      : characterSidebarVisible
        ? `min(calc(100vw - ${NAV_WIDTH} - ${SIDEBAR_WIDTH} - ${CHAT_CONTENT_PADDING} - ${CHAT_CONTENT_PADDING}), 100%)`
        : '100%',
    marginLeft: 'auto',
    marginRight: 'auto',
    boxSizing: 'border-box',
  }), [characterSidebarVisible, isMobile]);
  const handleResetAdvancedChatConfig = useCallback(() => {
    const resetConfig = normalizeAdvancedChatConfig(selectedCharacter);
    setAdvancedChatConfig(resetConfig);
    applyCharacterBackground(selectedCharacter?.background || null, selectedCharacter, resetConfig.wallpaper);
  }, [selectedCharacter]);

  const handleSetWallpaper = useCallback((nextWallpaper) => {
    if (!nextWallpaper) return null;
    const rawId = nextWallpaper.id;
    const isCustomUpload = rawId === CUSTOM_UPLOAD_WALLPAPER_ID;
    // Custom uploads live only as in-memory blob URLs, so the persisted
    // setting falls back to the character's default wallpaper.
    const wallpaperId = isCustomUpload
      ? getCharacterDefaultWallpaperId(characterBackground, selectedCharacter)
      : resolveConfigWallpaperId(rawId, characterBackground, selectedCharacter);

    setWallpaper({
      id: isCustomUpload ? CUSTOM_UPLOAD_WALLPAPER_ID : wallpaperId,
      url: nextWallpaper.url || null,
    });

    if (advancedChatConfig.wallpaper === wallpaperId) return advancedChatConfig;
    const nextConfig = { ...advancedChatConfig, wallpaper: wallpaperId };
    setAdvancedChatConfig(nextConfig);
    // Returned so the sidebar can auto-save this exact snapshot (the state
    // update above won't be visible to a save fired in the same event).
    return nextConfig;
  }, [advancedChatConfig, characterBackground, selectedCharacter]);
  const handleUnpinMemory = useCallback((messageId) => {
    return handleTogglePin(messageId, false);
  }, [handleTogglePin]);
  const handleOpenPersonaModal = useCallback(() => {
    setPersonaModal({ show: true });
  }, []);
  const handleOpenCharacterShare = useCallback(() => {
    setShowShareCharacter(true);
  }, []);

  // Initialization gate: until the entry data (character/scene/persona) for
  // this chat has been fetched, show a standard centered spinner instead of a
  // partially-loaded chat UI.
  if (initLoading) {
    return (
      <PageWrapper>
        <div
          className="d-flex justify-content-center align-items-center"
          style={{ height: '100%', width: '100%', background: '#fff' }}
        >
          <div className="spinner-border text-primary" role="status" style={{ width: 40, height: 40 }}>
            <span className="visually-hidden">加载中...</span>
          </div>
        </div>
      </PageWrapper>
    );
  }

  // Show welcome for the full lifetime of a new chat so it scrolls with the conversation.
  const showWelcome = isNewChat.current;

  return (
    <PageWrapper>
    <div
      className="chat-page-shell"
      style={{ 
      display: 'flex', 
      height: '100%', 
      background: '#fff', 
      minHeight: 0,
      position: 'relative',
      width: '100%'
      }}>
      {!characterSidebarVisible && (
        <SidebarToggleButton
          showHint={showChatSettingsHint}
          isMobile={isMobile}
          characterSidebarVisible={characterSidebarVisible}
          onToggle={() => {
            hideChatSettingsHint();
            onToggleCharacterSidebar();
          }}
        />
      )}
      {/* Main Chat Area */}
      <div style={{ 
        flex: 1, 
        minWidth: 0, 
        display: 'flex', 
        flexDirection: 'column', 
        minHeight: 0, 
        // Acts as the containing block for absolutely positioned descendants so
        // none of them can escape to the shell above and inflate its scroll
        // range (see the `.footnotes` note in ChatBubble.css).
        position: 'relative',
        zIndex: 1,
        // One shorthand on purpose: a gradient lives in `background-image`, so
        // pairing a `background` shorthand with a separate `backgroundImage:
        // 'none'` would wipe the gradient for every preset.
        background: selectedWallpaper?.url
          ? `#fff url(${selectedWallpaper.url}) center/cover no-repeat`
          : (selectedWallpaper?.css || '#fff'),
        borderRadius: 0,
        margin: 0,
        boxShadow: 'none',
        overflow: 'hidden', 
        height: 'auto',
        }}>
        <ChatConversationArea
          chatId={selectedChat?.chat_id}
          activeBranchId={selectedChat?.active_branch_id}
          chatContentRailStyle={chatContentRailStyle}
          selectedWallpaper={selectedWallpaper}
          chatState={chatState}
          showWelcome={showWelcome}
          selectedCharacter={selectedCharacter}
          selectedScene={selectedScene}
          selectedPersona={selectedPersona}
          userProfilePicture={userData?.profile_pic}
          userBanType={userData?.ban_type}
          userBanUntil={userData?.ban_until}
          isMobile={isMobile}
          cleanMode={advancedChatConfig?.interface_preference === 'clean'}
          timestampGapSeconds={selectedChat?.timestamp_gap_seconds}
          branches={activeChatBranches}
          editingMessageIdRef={editingMessageIdRef}
          editingMessageIdSetterRef={editingMessageIdSetterRef}
          editingMessageTextRef={editingMessageTextRef}
          editingMessageTextSetterRef={editingMessageTextSetterRef}
          branchSelectionPendingRef={branchSelectionPendingRef}
          branchSelectionPendingSetterRef={branchSelectionPendingSetterRef}
          renderMessageContent={renderMessageContent}
          messagesEndRef={messagesEndRef}
          revealMessageRef={revealMessageRef}
          hasOlderMessages={hasOlderMessages}
          onLoadOlderMessages={loadOlderMessages}
          onTogglePin={handleTogglePin}
          onCopyMessage={handleCopyMessage}
          onCancelEditing={handleCancelEditingMessage}
          onSaveEditedMessage={handleSaveEditedMessage}
          onResendMessage={handleResendMessage}
          onStartEditing={handleStartEditingMessage}
          onSelectBranch={handleSelectBranch}
          creditLimits={creditLimits}
          advancedChatConfig={advancedChatConfig}
          sessionToken={sessionToken}
          toast={toast}
          draftStorageKey={draftKeys.activeKey}
          draftFallbackKey={draftKeys.fallbackKey}
          inputRef={inputRef}
          inputSetterRef={inputSetterRef}
          onSend={handleSendMessage}
          onAbort={handleAbortSend}
          onShareSelection={handleShareSelection}
        />
      </div>
      <CharacterSidebar
        characterSidebarVisible={characterSidebarVisible}
        onToggleCharacterSidebar={onToggleCharacterSidebar}
        onNewChat={handleNewChat}
        selectedCharacter={selectedCharacter}
        selectedPersona={selectedPersona}
        selectedScene={selectedScene}
        userData={userData}
        characterId={characterId}
        selectedChat={selectedChat}
        editingChatId={editingChatId}
        newTitle={newTitle}
        setNewTitle={setNewTitle}
        setEditingChatId={setEditingChatId}
        menuOpenId={menuOpenId}
        setMenuOpenId={setMenuOpenId}
        handleRename={handleRename}
        handleDelete={handleDelete}
        loadChat={loadChat}
        showChatHistory={showChatHistory}
        setShowChatHistory={setShowChatHistory}
        onImportChat={handleImportChat}
        importingChat={chatImportProgress !== null}
        initializeChat={initializeChat}
        likeEntity={likeEntity}
        unlikeEntity={unlikeEntity}
        hasLiked={hasLiked}
        setSelectedPersona={setSelectedPersona}
        setSelectedScene={setSelectedScene}
        setSelectedCharacter={setSelectedCharacter}
        navigate={navigate}
        advancedChatConfig={advancedChatConfig}
        setAdvancedChatConfig={setAdvancedChatConfig}
        onResetAdvancedChatConfig={handleResetAdvancedChatConfig}
        onSaveAdvancedChatConfig={saveUserCharacterConfig}
        wallpaper={wallpaper}
        onSetWallpaper={handleSetWallpaper}
        characterPicture={selectedCharacter?.picture}
        characterBackground={characterBackground}
        chatState={chatState}
        maxPinnedMemories={MAX_PINNED_MEMORIES}
        onJumpToPinnedMemory={jumpToMessage}
        onUnpinMemory={handleUnpinMemory}
        onAddMemory={handleAddManualMemory}
        onUpdateMemory={handleUpdateMemory}
        onDeleteManualMemory={handleRemoveManualMemory}
        isMobile={isMobile}
        setPersonaModalShow={handleOpenPersonaModal}
        onOpenCharacterShare={handleOpenCharacterShare}
      />
    </div>

      <ChatModals
        initModal={initModal}
        initLoading={initLoading}
        selectedScene={selectedScene}
        selectedCharacter={selectedCharacter}
        setSelectedCharacter={setSelectedCharacter}
        startChatFromSceneSelection={startChatFromSceneSelection}
        initialized={initialized}
        navigate={navigate}
        setInitModal={setInitModal}
        isMobile={isMobile}
        characterModal={characterModal}
        setCharacterModal={setCharacterModal}
        setCharacterId={setCharacterId}
        personaModal={personaModal}
        setPersonaModal={setPersonaModal}
        setSelectedPersona={setSelectedPersona}
        sessionToken={sessionToken}
        refreshUserData={refreshUserData}
        userData={userData}
        confirmModal={confirmModal}
        setConfirmModal={setConfirmModal}
        handleDeleteConfirmed={handleDeleteConfirmed}
        advancedChatConfirm={advancedChatConfirm}
        handleAdvancedChatConfirm={handleAdvancedChatConfirm}
        handleAdvancedChatExit={handleAdvancedChatExit}
      />

      <ShareScreenshotDialog
        show={showShareScreenshot}
        onClose={() => setShowShareScreenshot(false)}
        messages={selectedMessagesForShare}
        character={selectedCharacter}
        scene={selectedScene}
        persona={selectedPersona}
        userData={userData}
        wallpaperUrl={selectedWallpaper?.url || null}
        wallpaperId={wallpaper.id}
        interfacePreference={advancedChatConfig?.interface_preference}
      />

      {/* Shares the entity itself as a card — the replacement for the old
          "copy chat link" action. A scene wins over its character, matching how
          the chat's own title and share payload resolve the entity. */}
      <ShareCharacterDialog
        show={showShareCharacter}
        onClose={() => setShowShareCharacter(false)}
        entity={selectedScene || selectedCharacter}
        type={selectedScene ? 'scene' : 'character'}
        id={(selectedScene || selectedCharacter)?.id}
      />

      {chatImportProgress && <ChatImportOverlay fileName={chatImportProgress.fileName} />}
    </PageWrapper>
  );
}