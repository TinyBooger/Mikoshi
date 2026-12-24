import React from 'react';
import { createPortal } from 'react-dom';
import SecondaryButton from './SecondaryButton';
import { useToast } from './ToastProvider';

import InfoCard from './InfoCard';
import ContentReportModal from './ContentReportModal';
import { AVAILABLE_MODEL_IDS } from '../utils/modelConfigs';
import { getTokenTiers, normalizeTokenTierValue } from '../utils/chatConfigHelpers';
import GenerationParamSlider from './GenerationParamSlider';
import { clampGenerationParam, clampGenerationParamsToModel, defaultGenerationParams, formatParamValue, getGenerationParamSpec, hasGenerationParamOverride, isGenerationParamSet, supportsGenerationParam } from '../utils/generationParams';
import ModelSelect from './ModelSelect';
import { SIDEBAR_WIDTH, SIDEBAR_BORDER_WIDTH } from '../constants/layout';
import { WALLPAPER_OPTIONS } from '../utils/chatPageConstants';
import { resolveBackgroundPresetId } from '../utils/backgroundPresets';
import { getMessagePreview, MAX_PINNED_MEMORY_LENGTH } from '../utils/chatHelpers';
import { selectChatHistoryForMode } from '../utils/chatHistorySelection';

// Mirrors MAX_IMPORT_BYTES in backend/routes/chat.py.
const MAX_IMPORT_MB = 25;
const MAX_IMPORT_BYTES = MAX_IMPORT_MB * 1024 * 1024;

const PinnedMemoryManager = React.memo(function PinnedMemoryManager({
  chatState,
  selectedCharacter,
  maxPinnedMemories,
  onJumpToPinnedMemory,
  onUnpinMemory,
  onAddMemory,
  onUpdateMemory,
  onDeleteManualMemory,
  isMobile,
}) {
  const toast = useToast();
  const pinnedMessagesRef = React.useRef([]);
  const manualMemoriesRef = React.useRef([]);
  const subscribe = React.useCallback(
    (listener) => {
      const unsubscribeMessages = chatState.subscribe('messages', listener);
      const unsubscribeStoredPins = chatState.subscribe('storedPinnedMessages', listener);
      const unsubscribeManual = chatState.subscribe('storedManualMemories', listener);
      return () => {
        unsubscribeMessages();
        unsubscribeStoredPins();
        unsubscribeManual();
      };
    },
    [chatState],
  );
  const getPinnedMessages = React.useCallback(() => {
    const messages = chatState.get('messages');
    // Pins stored on the server may sit above the loaded window and may carry
    // edited memory text, so the stored copy comes first.
    const storedPinnedMessages = chatState.get('storedPinnedMessages') || [];
    const seenIds = new Set();
    const nextPinnedMessages = [];
    for (const message of storedPinnedMessages) {
      if (!message?.message_id || message?.role === 'system' || seenIds.has(message.message_id)) continue;
      seenIds.add(message.message_id);
      nextPinnedMessages.push(message);
    }
    for (const message of messages) {
      if (message?.role === 'system' || !message?.message_id || !message?.is_pinned) continue;
      if (seenIds.has(message.message_id)) continue;
      seenIds.add(message.message_id);
      nextPinnedMessages.push(message);
    }
    const previousPinnedMessages = pinnedMessagesRef.current;
    if (
      nextPinnedMessages.length === previousPinnedMessages.length
      && nextPinnedMessages.every((message, index) => message === previousPinnedMessages[index])
    ) {
      return previousPinnedMessages;
    }
    pinnedMessagesRef.current = nextPinnedMessages;
    return nextPinnedMessages;
  }, [chatState]);
  const getManualMemories = React.useCallback(() => {
    const nextManualMemories = chatState.get('storedManualMemories') || [];
    if (nextManualMemories === manualMemoriesRef.current) return manualMemoriesRef.current;
    manualMemoriesRef.current = nextManualMemories;
    return nextManualMemories;
  }, [chatState]);
  const messages = React.useSyncExternalStore(subscribe, getPinnedMessages, getPinnedMessages);
  const manualMemories = React.useSyncExternalStore(subscribe, getManualMemories, getManualMemories);
  const [showMemoryManagement, setShowMemoryManagement] = React.useState(false);
  const [editingKey, setEditingKey] = React.useState(null);
  const [editingContent, setEditingContent] = React.useState('');
  const [isAdding, setIsAdding] = React.useState(false);
  const [newContent, setNewContent] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  const allMemories = React.useMemo(() => [
    ...messages.map((message) => ({
      kind: 'message',
      id: message.message_id,
      role: message.role,
      content: message.content || '',
      preview: getMessagePreview(message.content || ''),
      isEdited: !!message.is_memory_edited,
    })),
    ...manualMemories.map((memory) => ({
      kind: 'manual',
      id: memory.memory_id,
      role: 'memory',
      content: memory.content || '',
      preview: getMessagePreview(memory.content || ''),
      isEdited: false,
    })),
  ], [messages, manualMemories]);
  const limitReached = allMemories.length >= maxPinnedMemories;

  const validateContent = (value) => {
    const content = value.trim();
    if (!content) {
      toast.show('请输入记忆槽内容。', { type: 'warning' });
      return null;
    }
    if (content.length > MAX_PINNED_MEMORY_LENGTH) {
      toast.show(`每个记忆槽最多 ${MAX_PINNED_MEMORY_LENGTH} 个字符。`, { type: 'warning' });
      return null;
    }
    return content;
  };

  const startEditing = (memory) => {
    if (saving) return;
    setEditingKey(`${memory.kind}:${memory.id}`);
    setEditingContent(memory.content);
    setIsAdding(false);
    setNewContent('');
  };

  const cancelEditing = () => {
    if (saving) return;
    setEditingKey(null);
    setEditingContent('');
  };

  const submitEdit = async (memory) => {
    const content = validateContent(editingContent);
    if (!content || saving) return;
    setSaving(true);
    const updated = await onUpdateMemory?.(memory.id, content);
    setSaving(false);
    if (updated) {
      setEditingKey(null);
      setEditingContent('');
    }
  };

  const openAddForm = () => {
    if (saving) return;
    if (limitReached) {
      toast.show(`每个对话最多可使用 ${maxPinnedMemories} 个记忆槽。`, { type: 'warning' });
      return;
    }
    setEditingKey(null);
    setEditingContent('');
    setIsAdding(true);
  };

  const cancelAdding = () => {
    if (saving) return;
    setIsAdding(false);
    setNewContent('');
  };

  const submitAdd = async () => {
    const content = validateContent(newContent);
    if (!content || saving) return;
    setSaving(true);
    const added = await onAddMemory?.(content);
    setSaving(false);
    if (added) {
      setIsAdding(false);
      setNewContent('');
    }
  };

  const deleteManualMemory = async (memory) => {
    if (saving) return;
    setSaving(true);
    const deleted = await onDeleteManualMemory?.(memory.id);
    setSaving(false);
    if (deleted && editingKey === `${memory.kind}:${memory.id}`) {
      setEditingKey(null);
      setEditingContent('');
    }
  };

  const textareaStyle = {
    width: '100%',
    resize: 'vertical',
    minHeight: 68,
    border: '1px solid #d8d3e8',
    borderRadius: 8,
    padding: '0.42rem 0.5rem',
    fontSize: '0.8rem',
    lineHeight: 1.4,
    color: '#1f2937',
    background: '#fff',
    outline: 'none',
  };
  const formFooterStyle = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 6,
  };
  const saveButtonStyle = {
    border: 'none',
    borderRadius: 8,
    padding: '0.22rem 0.62rem',
    fontSize: '0.74rem',
    fontWeight: 600,
    color: '#fff',
    background: '#6d5bd0',
    opacity: saving ? 0.65 : 1,
  };

  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
        <h6 style={{ fontWeight: 700, margin: 0, fontSize: '1.02rem', color: '#2f2b3d' }}>
          记忆槽
        </h6>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: '0.76rem', color: '#6b7280' }}>
            {allMemories.length}/{maxPinnedMemories}
          </span>
          <SecondaryButton
            type="button"
            isMobile={isMobile}
            onClick={() => setShowMemoryManagement((previous) => !previous)}
          >
            {showMemoryManagement ? '隐藏' : '显示'}
          </SecondaryButton>
        </div>
      </div>
      {showMemoryManagement && (
        <div style={{ maxHeight: 380, overflowY: 'auto', borderRadius: 12, background: '#f8f7fc', padding: 8, border: '1px solid #ece9f4' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
            <span style={{ fontSize: '0.72rem', color: '#6b7280', lineHeight: 1.35 }}>
              固定消息或手动记录，都会随每次对话发送给模型。
            </span>
            <button
              type="button"
              onClick={openAddForm}
              disabled={limitReached || saving || isAdding}
              className="btn btn-sm btn-link p-0"
              style={{
                fontSize: '0.74rem',
                color: '#6d5bd0',
                textDecoration: 'none',
                fontWeight: 600,
                whiteSpace: 'nowrap',
                opacity: limitReached || saving || isAdding ? 0.5 : 1,
              }}
            >
              <i className="bi bi-plus-lg me-1"></i>
              添加记忆槽
            </button>
          </div>

          {isAdding && (
            <div
              style={{
                background: '#fff',
                borderRadius: 10,
                border: '1px solid #d8ccf5',
                padding: '0.5rem 0.6rem',
                marginBottom: 6,
              }}
            >
              <div style={{ fontSize: '0.72rem', color: '#475569', fontWeight: 600, marginBottom: 4 }}>
                新增记忆槽
              </div>
              <textarea
                value={newContent}
                onChange={(event) => setNewContent(event.target.value)}
                maxLength={MAX_PINNED_MEMORY_LENGTH}
                rows={3}
                autoFocus
                disabled={saving}
                placeholder="写下一段希望角色始终记住的内容…"
                aria-label="新增记忆槽"
                style={textareaStyle}
              />
              <div style={formFooterStyle}>
                <span style={{ fontSize: '0.68rem', color: '#9ca3af' }}>
                  {newContent.length}/{MAX_PINNED_MEMORY_LENGTH}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button
                    type="button"
                    onClick={cancelAdding}
                    disabled={saving}
                    className="btn btn-sm btn-link p-0"
                    style={{ fontSize: '0.74rem', color: '#6b7280', textDecoration: 'none' }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={submitAdd}
                    disabled={saving || !newContent.trim()}
                    style={{ ...saveButtonStyle, opacity: saving || !newContent.trim() ? 0.55 : 1 }}
                  >
                    {saving ? '保存中…' : '保存'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {allMemories.length === 0 && !isAdding ? (
            <div style={{ fontSize: '0.82rem', color: '#6b7280', padding: '0.35rem 0.5rem', lineHeight: 1.4 }}>
              还没有记忆槽。可固定消息，或点击“添加记忆槽”手动记录。
            </div>
          ) : (
            allMemories.map((memory) => {
              const memoryKey = `${memory.kind}:${memory.id}`;
              const isEditing = editingKey === memoryKey;
              return (
                <div
                  key={memoryKey}
                  style={{
                    background: '#fff',
                    borderRadius: 10,
                    border: isEditing ? '1px solid #c7b9f2' : '1px solid #ece9f4',
                    padding: '0.46rem 0.6rem',
                    marginBottom: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                    <span style={{ fontSize: '0.72rem', color: '#475569', fontWeight: 600 }}>
                      {memory.kind === 'manual'
                        ? (<><i className="bi bi-pencil-square me-1"></i>手动记忆槽</>)
                        : (memory.role === 'user' ? '你' : (selectedCharacter?.name || '助手'))}
                      {memory.isEdited && (
                        <span style={{ marginLeft: 6, fontSize: '0.66rem', color: '#7c3aed', fontWeight: 500 }}>
                          已编辑
                        </span>
                      )}
                    </span>
                    {!isEditing && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          onClick={() => startEditing(memory)}
                          disabled={saving}
                          className="btn btn-sm btn-link p-0"
                          style={{ fontSize: '0.72rem', color: '#6d5bd0', textDecoration: 'none' }}
                        >
                          <i className="bi bi-pencil me-1"></i>
                          编辑
                        </button>
                        {memory.kind === 'manual' ? (
                          <button
                            type="button"
                            onClick={() => deleteManualMemory(memory)}
                            disabled={saving}
                            className="btn btn-sm btn-link p-0"
                            style={{ fontSize: '0.72rem', color: '#b91c1c', textDecoration: 'none' }}
                          >
                            <i className="bi bi-trash me-1"></i>
                            删除
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onUnpinMemory?.(memory.id)}
                            className="btn btn-sm btn-link p-0"
                            style={{ fontSize: '0.72rem', color: '#b91c1c', textDecoration: 'none' }}
                          >
                            <i className="bi bi-pin-angle me-1"></i>
                            取消固定
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {isEditing ? (
                    <>
                      <textarea
                        value={editingContent}
                        onChange={(event) => setEditingContent(event.target.value)}
                        maxLength={MAX_PINNED_MEMORY_LENGTH}
                        rows={3}
                        autoFocus
                        disabled={saving}
                        aria-label="编辑记忆槽"
                        style={textareaStyle}
                      />
                      <div style={formFooterStyle}>
                        <span style={{ fontSize: '0.68rem', color: '#9ca3af' }}>
                          {editingContent.length}/{MAX_PINNED_MEMORY_LENGTH}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button
                            type="button"
                            onClick={cancelEditing}
                            disabled={saving}
                            className="btn btn-sm btn-link p-0"
                            style={{ fontSize: '0.74rem', color: '#6b7280', textDecoration: 'none' }}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            onClick={() => submitEdit(memory)}
                            disabled={saving || !editingContent.trim()}
                            style={{ ...saveButtonStyle, opacity: saving || !editingContent.trim() ? 0.55 : 1 }}
                          >
                            {saving ? '保存中…' : '保存'}
                          </button>
                        </div>
                      </div>
                    </>
                  ) : memory.kind === 'manual' ? (
                    <div
                      title={memory.content}
                      style={{
                        fontSize: '0.8rem',
                        color: '#1f2937',
                        lineHeight: 1.35,
                        width: '100%',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {memory.preview}
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onJumpToPinnedMemory?.(memory.id)}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        padding: 0,
                        fontSize: '0.8rem',
                        color: '#1f2937',
                        textAlign: 'left',
                        width: '100%',
                        lineHeight: 1.35,
                      }}
                      title={memory.content}
                    >
                      {memory.preview}
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
});

// Accept all required props for the sidebar
const CharacterSidebar = React.memo(function CharacterSidebar({
  characterSidebarVisible,
  onToggleCharacterSidebar,
  onNewChat,
  selectedCharacter,
  selectedPersona,
  selectedScene,
  userData,
  characterId,
  selectedChat,
  editingChatId,
  newTitle,
  setNewTitle,
  setEditingChatId,
  menuOpenId,
  setMenuOpenId,
  handleRename,
  handleDelete,
  loadChat,
  showChatHistory,
  setShowChatHistory,
  onImportChat,
  importingChat,
  initializeChat,
  likeCharacter,
  likeEntity, // <-- add likeEntity
  unlikeEntity, // <-- add unlikeEntity
  likes,
  setSelectedPersona,
  setSelectedScene,
  setSelectedCharacter,
  navigate,
  hasLiked,
  advancedChatConfig,
  setAdvancedChatConfig,
  onResetAdvancedChatConfig,
  onSaveAdvancedChatConfig,
  wallpaper,
  onSetWallpaper,
  characterPicture,
  characterBackground,
  chatState,
  maxPinnedMemories = 10,
  onJumpToPinnedMemory,
  onUnpinMemory,
  onAddMemory,
  onUpdateMemory,
  onDeleteManualMemory,
  isMobile = false, // allow parent to pass isMobile, default false
  setPersonaModalShow, // <-- new prop to open PersonaModal
  onOpenCharacterShare, // <-- handler for the "分享角色卡片" dialog
}) {
  const [creatorHover, setCreatorHover] = React.useState(false);
  const [showFullTagline, setShowFullTagline] = React.useState(false);
  const [showProblemReport, setShowProblemReport] = React.useState(false);
  const [activeTab, setActiveTab] = React.useState('chat');
  const [activeHintKey, setActiveHintKey] = React.useState(null);
  const [shareIconFocused, setShareIconFocused] = React.useState(false);
  const [reportIconFocused, setReportIconFocused] = React.useState(false);
  const toast = useToast();
  const importChatInputRef = React.useRef(null);
  const wallpaperUploadInputRef = React.useRef(null);
  const chatMenuRefs = React.useRef(new Map());
  const [lastSavedConfig, setLastSavedConfig] = React.useState(() =>
    JSON.parse(JSON.stringify(advancedChatConfig)),
  );
  React.useEffect(() => {
    if (menuOpenId === null) return undefined;

    const handleOutsidePointerDown = (event) => {
      if (!chatMenuRefs.current.get(menuOpenId)?.contains(event.target)) {
        setMenuOpenId(null);
      }
    };

    document.addEventListener('pointerdown', handleOutsidePointerDown);
    return () => document.removeEventListener('pointerdown', handleOutsidePointerDown);
  }, [menuOpenId, setMenuOpenId]);
  // Re-sync saved baseline when the character changes (parent pushes new config)
  React.useEffect(() => {
    setLastSavedConfig(JSON.parse(JSON.stringify(advancedChatConfig)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCharacter?.id]);
  const isDirty =
    JSON.stringify(advancedChatConfig) !== JSON.stringify(lastSavedConfig);
  const persistConfigSnapshot = (configSnapshot) => {
    setLastSavedConfig(JSON.parse(JSON.stringify(configSnapshot)));
    onSaveAdvancedChatConfig?.(configSnapshot);
  };
  const handleSaveWithDirty = () => {
    persistConfigSnapshot(advancedChatConfig);
  };
  // Wallpaper picks auto-save immediately, like pressing 保存. The parent
  // returns the resulting config snapshot so the save sends the new wallpaper
  // and this component can update its dirty baseline.
  const applyWallpaperSelection = (nextWallpaper, { autoSave = true } = {}) => {
    const nextConfig = onSetWallpaper?.(nextWallpaper);
    if (!nextConfig || !autoSave || !selectedCharacter) return;
    if (JSON.stringify(nextConfig) === JSON.stringify(lastSavedConfig)) return;
    persistConfigSnapshot(nextConfig);
  };
  const selectedTokenTiers = getTokenTiers(advancedChatConfig?.model || 'deepseek-v4-flash');
  // Sliders for parameters the model ignores are hidden (see
  // supportsGenerationParam), so the UI never collects a value that does nothing.
  const showTopP = supportsGenerationParam(advancedChatConfig?.model, 'top_p');
  const showPresencePenalty = supportsGenerationParam(advancedChatConfig?.model, 'presence_penalty');
  const showFrequencyPenalty = supportsGenerationParam(advancedChatConfig?.model, 'frequency_penalty');
  const hiddenParamLabels = [
    showTopP ? null : 'Top P',
    showPresencePenalty ? null : '存在惩罚',
    showFrequencyPenalty ? null : '频率惩罚',
  ].filter(Boolean).join('、');

  const updateConfig = (key, value) => {
    setAdvancedChatConfig((prev) => ({
      ...prev,
      [key]: clampGenerationParam(prev.model, key, value),
    }));
  };
  // Single reset for the whole sampling block: every parameter returns to the
  // model's own default and is left out of the request.
  const resetGenerationParams = () => {
    setAdvancedChatConfig((prev) => ({ ...prev, ...defaultGenerationParams() }));
  };
  const handleModelChange = (nextModel) => {
    setAdvancedChatConfig((prev) => ({
      ...prev,
      // Existing overrides are re-clamped to the new model's provider ranges
      // (e.g. temperature 2.0 is valid for DeepSeek but not DashScope).
      ...clampGenerationParamsToModel(prev, nextModel),
      model: nextModel,
      // Output length follows the new model's own default; the previous tier
      // may exceed the new model's cap.
      max_tokens: null,
    }));
  };
  const InfoHint = ({ text }) => {
    const isOpen = activeHintKey === text;
    return (
      <span style={{ marginLeft: 6, display: 'inline-flex', alignItems: 'center', position: 'relative' }}>
        <button
          type="button"
          onClick={() => setActiveHintKey((prev) => (prev === text ? null : text))}
          title={text}
          aria-label={text}
          style={{
            width: isMobile ? 24 : 18,
            height: isMobile ? 24 : 18,
            border: 'none',
            background: 'transparent',
            color: '#6b7280',
            padding: 0,
            borderRadius: '50%',
            cursor: 'help',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <i className="bi bi-info-circle" style={{ fontSize: isMobile ? '0.95rem' : '0.85rem' }}></i>
        </button>
        {isOpen && (
          <div
            role="note"
            style={{
              position: 'absolute',
              top: 'calc(100% + 6px)',
              right: 0,
              zIndex: 20,
              minWidth: isMobile ? 220 : 260,
              maxWidth: isMobile ? 280 : 340,
              background: '#111827',
              color: '#f9fafb',
              borderRadius: 8,
              padding: '0.45rem 0.55rem',
              fontSize: '0.72rem',
              lineHeight: 1.35,
              boxShadow: '0 6px 18px rgba(0, 0, 0, 0.25)',
              textAlign: 'left',
            }}
          >
            {text}
          </div>
        )}
      </span>
    );
  };
  // Fix: Toggle menu for chat history dropdown, prevent event bubbling
  const toggleMenu = (chatId, e) => {
    e.stopPropagation();
    setMenuOpenId((currentMenuOpenId) => (currentMenuOpenId === chatId ? null : chatId));
  };
  const handleImportChatFile = (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !onImportChat || importingChat) return;

    // Reject oversize files here: an upload the server rejects with 413 can lose
    // its response while the body is still being sent, which surfaces as a bare
    // "Failed to fetch". The server check stays as the backstop.
    if (file.size > MAX_IMPORT_BYTES) {
      toast.show(`文件过大，最大 ${MAX_IMPORT_MB} MB。`, { type: 'error' });
      return;
    }

    // ChatPage owns the in-flight state so its blocking overlay covers the
    // whole page; the button below just mirrors it.
    onImportChat(file);
  };
  // Determine entry mode based on which entity is currently selected
  // Priority: Scene > Character > None (mutually exclusive states)
  const isSceneMode = !!selectedScene;
  const isCharacterMode = !isSceneMode && !!selectedCharacter;
  // The history list mirrors the entry mode so that picking an entry never
  // silently switches modes — see `selectChatHistoryForMode`.
  const modeChatHistory = React.useMemo(
    () => selectChatHistoryForMode(userData?.chat_history, { selectedCharacter, selectedScene, characterId }),
    [userData?.chat_history, selectedCharacter, selectedScene, characterId],
  );
  // Deleting the last remaining chat of the current entry mode would leave
  // 对话历史 with nothing to show, so it is blocked here. ProfilePage is left
  // alone: deleting a whole character/scene group is exactly its purpose.
  const canDeleteChat = modeChatHistory.length > 1;
  const sidebarMotion = '0.35s cubic-bezier(.4,0,.2,1)';

  // Mobile: a fixed, right-side slide-in drawer rendered over the content via
  // portal (a legitimate overlay pattern on small screens).
  const mobileSidebarStyle = {
    position: 'fixed',
    top: 0,
    right: 0,
    bottom: 0,
    width: '90vw',
    maxWidth: SIDEBAR_WIDTH,
    zIndex: 1000,
    background: 'rgba(255, 255, 255, 0.98)',
    boxShadow: 'none',
    borderLeft: `${SIDEBAR_BORDER_WIDTH} solid #e9ecef`,
    boxSizing: 'border-box',
    transform: characterSidebarVisible ? 'translateX(0)' : 'translateX(100%)',
    transition: `transform ${sidebarMotion}, opacity ${sidebarMotion}`,
    overscrollBehavior: 'contain',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    pointerEvents: characterSidebarVisible ? 'auto' : 'none',
    opacity: characterSidebarVisible ? 1 : 0,
    borderRadius: 0,
  };

  // Desktop: a real in-flow flex sibling. The outer wrapper collapses/expands
  // its width (reserving actual layout space) while the inner container keeps a
  // fixed width so its content never reflows during the slide. No portal, no
  // spacer, no duplicated magic width — flexbox guarantees the sidebar and Main
  // Chat Area widths always sum correctly.
  const desktopSidebarStyle = {
    flexShrink: 0,
    width: characterSidebarVisible ? SIDEBAR_WIDTH : '0px',
    height: '100%',
    minHeight: 0,
    overflow: 'hidden',
    transition: `width ${sidebarMotion}`,
    boxSizing: 'border-box',
    display: 'flex',
  };

  const desktopSidebarInnerStyle = {
    width: SIDEBAR_WIDTH,
    minWidth: SIDEBAR_WIDTH,
    height: '100%',
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    background: 'rgba(255, 255, 255, 0.98)',
    borderLeft: `${SIDEBAR_BORDER_WIDTH} solid #e9ecef`,
    boxSizing: 'border-box',
  };

  const sidebarBody = (
    <>
      <aside style={{ width: '100%', minHeight: 0, flex: 1, background: 'transparent', borderRadius: 0, margin: 0, boxShadow: 'none', display: 'flex', flexDirection: 'column', padding: '1.2rem 1.2rem 0.96rem 1.2rem', boxSizing: 'border-box', overflowY: 'auto', overflowX: 'hidden' }}>
          {/* CharacterSidebar Header: collapse toggle left, share + report right */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            height: '2.5rem',
            marginBottom: '0.75rem',
            flexShrink: 0,
          }}>
            <button
              type="button"
              onClick={() => onToggleCharacterSidebar()}
              aria-label="隐藏角色侧边栏"
              title="隐藏角色侧边栏"
              style={{
                border: 'none',
                background: 'transparent',
                padding: '0.2rem',
                margin: 0,
                color: '#232323',
                fontSize: '1.5rem',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                lineHeight: 1,
                borderRadius: 8,
                transition: 'background 0.16s',
              }}
              onMouseEnter={e => { e.currentTarget.style.background = 'rgba(220,208,245,0.55)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              <i className="bi bi-chevron-right" style={{ pointerEvents: 'none' }}></i>
            </button>
            {(selectedCharacter || selectedScene) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <button
                  type="button"
                  onClick={() => { if (onOpenCharacterShare) onOpenCharacterShare(); }}
                  aria-label="分享角色卡片"
                  title="分享角色卡片"
                  style={{
                    border: 'none',
                    background: 'none',
                    padding: 0,
                    color: '#2563eb',
                    cursor: 'pointer',
                    fontSize: '1.25rem',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    lineHeight: 1,
                  }}
                  onMouseEnter={() => setShareIconFocused(true)}
                  onMouseLeave={() => setShareIconFocused(false)}
                  onFocus={() => setShareIconFocused(true)}
                  onBlur={() => setShareIconFocused(false)}
                >
                  <i
                    className="bi bi-reply-fill"
                    style={{ pointerEvents: 'none', transform: 'scaleX(-1)' }}
                  ></i>
                </button>
                <button
                  type="button"
                  onClick={() => setShowProblemReport(true)}
                  title="举报"
                  aria-label="举报"
                  style={{
                    border: 'none',
                    background: 'none',
                    padding: 0,
                    color: '#dc3545',
                    cursor: 'pointer',
                    fontSize: '1.25rem',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    lineHeight: 1,
                  }}
                  onMouseEnter={() => setReportIconFocused(true)}
                  onMouseLeave={() => setReportIconFocused(false)}
                  onFocus={() => setReportIconFocused(true)}
                  onBlur={() => setReportIconFocused(false)}
                >
                  <i className={`bi ${reportIconFocused ? 'bi-exclamation-triangle-fill' : 'bi-exclamation-triangle'}`} style={{ pointerEvents: 'none' }}></i>
                </button>
              </div>
            )}
          </div>
          {/* Main Entity InfoCard */}
          <div style={{
            background: '#fff',
            borderRadius: '1rem',
            boxShadow: '0 2px 8px rgba(0,0,0,0.04)',
            marginBottom: 12,
            padding: '0.8rem',
            zIndex: 1,
            position: 'relative',
          }}>
            <InfoCard
              character={isCharacterMode ? selectedCharacter : undefined}
              scene={isSceneMode ? selectedScene : undefined}
              persona={undefined}
              creatorHover={creatorHover}
              setCreatorHover={setCreatorHover}
              onCreatorClick={() => {
                const entity = isCharacterMode ? selectedCharacter : isSceneMode ? selectedScene : null;
                if (entity?.creator_id) navigate(`/profile/${entity.creator_id}`);
              }}
              hasLiked={isCharacterMode ? { character: hasLiked.character } : isSceneMode ? { scene: hasLiked.scene } : {}}
              onLike={() => {
                if (isCharacterMode && selectedCharacter) {
                  if (hasLiked.character) {
                    unlikeEntity('character', selectedCharacter.id);
                  } else {
                    likeEntity('character', selectedCharacter.id);
                  }
                } else if (isSceneMode && selectedScene) {
                  if (hasLiked.scene) {
                    unlikeEntity('scene', selectedScene.id);
                  } else {
                    likeEntity('scene', selectedScene.id);
                  }
                }
              }}
              showFullTagline={showFullTagline}
              setShowFullTagline={setShowFullTagline}
              isPlaceholder={!selectedCharacter && !selectedScene}
              compact
            />

          </div>

          {/* New Chat Button */}
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
            <button
              type="button"
              onClick={() => {
                onNewChat();
                // Mobile: the sidebar is a full-height overlay drawer, so collapse
                // it once a new conversation starts. Desktop keeps it in place.
                if (isMobile && characterSidebarVisible) onToggleCharacterSidebar();
              }}
              className="fw-bold rounded-pill"
              style={{
                background: 'linear-gradient(180deg, rgba(243, 238, 249, 0.95) 0%, rgba(235, 229, 241, 0.9) 100%)',
                color: '#5f567f',
                border: '1px solid rgba(255, 255, 255, 0.78)',
                boxShadow: '0 8px 16px rgba(141, 125, 176, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.85)',
                backdropFilter: 'blur(8px)',
                WebkitBackdropFilter: 'blur(8px)',
                fontSize: isMobile ? '0.78rem' : '0.86rem',
                padding: isMobile ? '0.32rem 1.1rem' : '0.4rem 1.6rem',
                letterSpacing: isMobile ? '0.12px' : '0.16px',
                transition: 'background 0.16s ease, color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease',
                outline: 'none',
                cursor: 'pointer',
              }}
              onMouseEnter={e => {
                e.currentTarget.style.background = 'linear-gradient(180deg, rgba(246, 241, 251, 0.98) 0%, rgba(239, 233, 246, 0.92) 100%)';
                e.currentTarget.style.color = '#554d73';
                e.currentTarget.style.boxShadow = '0 10px 18px rgba(141, 125, 176, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.88)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }}
              onMouseLeave={e => {
                e.currentTarget.style.background = 'linear-gradient(180deg, rgba(243, 238, 249, 0.95) 0%, rgba(235, 229, 241, 0.9) 100%)';
                e.currentTarget.style.color = '#5f567f';
                e.currentTarget.style.boxShadow = '0 8px 16px rgba(141, 125, 176, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.85)';
                e.currentTarget.style.transform = 'translateY(0)';
              }}
            >
              <i className="bi bi-plus-circle me-2"></i> 新对话
            </button>
          </div>

          <div
            style={{
              position: 'sticky',
              top: 0,
              zIndex: 5,
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 6,
              marginBottom: 12,
              padding: 4,
              borderRadius: 12,
              background: 'rgba(255, 255, 255, 0.42)',
              border: '1px solid rgba(255, 255, 255, 0.75)',
              boxShadow: '0 8px 18px rgba(141, 125, 176, 0.15), inset 0 1px 0 rgba(255, 255, 255, 0.85)',
              backdropFilter: 'blur(8px)',
              WebkitBackdropFilter: 'blur(8px)',
              backgroundClip: 'padding-box',
            }}
          >
            <button
              type="button"
              aria-pressed={activeTab === 'chat'}
              onClick={() => setActiveTab('chat')}
              style={{
                border: 'none',
                borderRadius: 10,
                minHeight: 34,
                background: activeTab === 'chat'
                  ? 'linear-gradient(180deg, rgba(243, 238, 249, 0.95) 0%, rgba(235, 229, 241, 0.9) 100%)'
                  : 'transparent',
                color: activeTab === 'chat' ? '#5f567f' : '#8d86a6',
                fontSize: '0.82rem',
                fontWeight: activeTab === 'chat' ? 700 : 600,
                boxShadow: activeTab === 'chat'
                  ? '0 6px 14px rgba(141, 125, 176, 0.2), inset 0 1px 0 rgba(255,255,255,0.86)'
                  : 'none',
                transition: 'background 0.16s ease, color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease',
                cursor: 'pointer',
              }}
              onMouseEnter={e => {
                if (activeTab !== 'chat') {
                  e.currentTarget.style.background = 'rgba(220,208,245,0.45)';
                  e.currentTarget.style.color = '#736b92';
                }
              }}
              onMouseLeave={e => {
                if (activeTab !== 'chat') {
                  e.currentTarget.style.background = 'transparent';
                  e.currentTarget.style.color = '#8d86a6';
                }
              }}
            >
              聊天
            </button>
            <button
              type="button"
              aria-pressed={activeTab === 'advanced'}
              onClick={() => setActiveTab('advanced')}
              style={{
                border: 'none',
                borderRadius: 10,
                minHeight: 34,
                background: activeTab === 'advanced'
                  ? 'linear-gradient(180deg, rgba(243, 238, 249, 0.95) 0%, rgba(235, 229, 241, 0.9) 100%)'
                  : 'transparent',
                color: activeTab === 'advanced' ? '#5f567f' : '#8d86a6',
                fontSize: '0.82rem',
                fontWeight: activeTab === 'advanced' ? 700 : 600,
                boxShadow: activeTab === 'advanced'
                  ? '0 6px 14px rgba(141, 125, 176, 0.2), inset 0 1px 0 rgba(255,255,255,0.86)'
                  : 'none',
                transition: 'background 0.16s ease, color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease',
                cursor: 'pointer',
              }}
              onMouseEnter={e => {
                if (activeTab !== 'advanced') {
                  e.currentTarget.style.background = 'rgba(220,208,245,0.45)';
                  e.currentTarget.style.color = '#736b92';
                }
              }}
              onMouseLeave={e => {
                if (activeTab !== 'advanced') {
                  e.currentTarget.style.background = 'transparent';
                  e.currentTarget.style.color = '#8d86a6';
                }
              }}
            >
              高级
            </button>
          </div>

          {activeTab === 'chat' && (
            <>
          {/* Character Selection Box (only in Scene Mode) */}
          {isSceneMode && selectedCharacter && (
            <div style={{
              background: '#f5f6fa',
              borderRadius: '0.9rem',
              padding: '0.8rem',
              marginBottom: 14,
              border: '1px solid rgba(24, 25, 26, 0.08)',
            }}>
              <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#888', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.01em' }}>
                已选择角色
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                <img
                  src={(selectedCharacter.avatar_picture || selectedCharacter.picture)
                    ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(selectedCharacter.avatar_picture || selectedCharacter.picture).replace(/^\//, '')}`
                    : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'%3E%3Crect fill='%236b8cff' width='40' height='40'/%3E%3C/svg%3E`
                  }
                  alt={selectedCharacter.name}
                  style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover' }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: '0.88rem', fontWeight: 600, color: '#232323', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {selectedCharacter.name}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Persona Selection Box (Character and Scene Mode) */}
          {(isCharacterMode || isSceneMode) && (
            <div style={{
              background: selectedPersona ? '#f5f6fa' : '#fff',
              borderRadius: '0.9rem',
              padding: '0.8rem',
              marginBottom: 14,
              border: selectedPersona ? '1px solid rgba(24, 25, 26, 0.08)' : '1.2px dashed #d1d5db',
              cursor: 'pointer',
              transition: 'all 0.16s',
            }}
            onMouseEnter={(e) => {
              if (!selectedPersona) {
                e.currentTarget.style.borderColor = '#18191a';
                e.currentTarget.style.background = '#f9fafb';
              }
            }}
            onMouseLeave={(e) => {
              if (!selectedPersona) {
                e.currentTarget.style.borderColor = '#d1d5db';
                e.currentTarget.style.background = '#fff';
              }
            }}
            onClick={() => {
              if (setPersonaModalShow) {
                setPersonaModalShow();
              }
            }}
            >
              <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#888', marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.01em' }}>
                自设
              </div>
              {selectedPersona ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <img
                    src={(selectedPersona.avatar_picture || selectedPersona.picture)
                      ? `${window.API_BASE_URL.replace(/\/$/, '')}/${(selectedPersona.avatar_picture || selectedPersona.picture).replace(/^\//, '')}`
                      : `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'%3E%3Crect fill='%23a28bff' width='40' height='40'/%3E%3C/svg%3E`
                      }
                    alt={selectedPersona.name}
                    style={{ width: 40, height: 40, borderRadius: '50%', objectFit: 'cover' }}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: '0.88rem', fontWeight: 600, color: '#232323', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {selectedPersona.name}
                    </div>
                  </div>
                </div>
              ) : (
                <div style={{ fontSize: '0.88rem', color: '#888', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <i className="bi bi-plus-circle" style={{ fontSize: '0.9rem' }}></i>
                  添加我的自设
                </div>
              )}
            </div>
          )}

          <div
            style={{
              background: '#fff',
              borderRadius: '0.9rem',
              padding: '0.8rem',
              marginBottom: 14,
              border: '1.2px solid #e5e7eb',
            }}
          >
            <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#888', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.01em' }}>
              聊天背景
            </div>
            {(() => {
              const backgroundOptions = [
                ...WALLPAPER_OPTIONS.map((option) => ({
                  id: option.id,
                  label: option.label,
                  kind: 'preset',
                  css: option.css || 'linear-gradient(135deg,#f8fafc,#e5e7eb)',
                })),
                ...(characterBackground?.type === 'upload' && characterBackground?.url
                  ? [{
                    id: 'character_upload',
                    label: '作者上传背景',
                    kind: 'character_upload',
                    url: `${window.API_BASE_URL.replace(/\/$/, '')}/${String(characterBackground.url).replace(/\\/g, '/').replace(/^\//, '')}`,
                  }]
                  : []),
                {
                  id: 'character_picture',
                  label: '角色图片',
                  kind: 'character_picture',
                  url: characterPicture
                    ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(characterPicture).replace(/\\/g, '/').replace(/^\//, '')}`
                    : null,
                },
                {
                  id: 'custom_upload',
                  label: '上传自定义',
                  kind: 'custom_upload',
                  url: wallpaper.id === 'custom_upload' ? wallpaper.url : null,
                },
              ];
              const isPreset = WALLPAPER_OPTIONS.some(
                (option) => option.id === resolveBackgroundPresetId(wallpaper.id),
              );
              const selectedId = isPreset ? resolveBackgroundPresetId(wallpaper.id) : wallpaper.id;
              const selectedIndex = Math.max(0, backgroundOptions.findIndex((option) => option.id === selectedId));
              const selectedOption = backgroundOptions[selectedIndex];
              const characterPictureUrl = backgroundOptions.find((option) => option.kind === 'character_picture')?.url;

              const selectBackground = (option) => {
                if (option.kind === 'preset') {
                  applyWallpaperSelection({ id: option.id, url: null });
                } else if (option.kind === 'character_upload' && option.url) {
                  applyWallpaperSelection({ id: option.id, url: option.url });
                } else if (option.kind === 'character_picture' && option.url) {
                  applyWallpaperSelection({ id: option.id, url: option.url });
                } else if (option.kind === 'custom_upload') {
                  if (wallpaper.id !== 'custom_upload') {
                    // Only opens the picker; auto-save once a file is chosen.
                    applyWallpaperSelection({ id: 'custom_upload', url: null }, { autoSave: false });
                  }
                  wallpaperUploadInputRef.current?.click();
                }
              };

              return (
                <>
                  <div
                    role="group"
                    aria-label="选择聊天背景"
                    style={{
                      position: 'relative',
                      display: 'grid',
                      gridTemplateColumns: `repeat(${backgroundOptions.length}, minmax(0, 1fr))`,
                      gap: 2,
                      padding: 3,
                      borderRadius: 12,
                      background: '#f3f4f6',
                      isolation: 'isolate',
                    }}
                  >
                    <div
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        zIndex: -1,
                        top: 3,
                        bottom: 3,
                        left: 3,
                        width: `calc((100% - 6px) / ${backgroundOptions.length})`,
                        borderRadius: 9,
                        background: '#fff',
                        boxShadow: '0 1px 4px rgba(31, 41, 55, 0.16)',
                        transform: `translateX(${selectedIndex * 100}%)`,
                        transition: 'transform 320ms cubic-bezier(0.2, 0.8, 0.2, 1)',
                      }}
                    />
                    {backgroundOptions.map((option, index) => {
                      const selected = index === selectedIndex;
                      const disabled = option.kind === 'character_picture' && !option.url;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          title={option.label}
                          aria-label={option.label}
                          aria-pressed={selected}
                          disabled={disabled}
                          onClick={() => selectBackground(option)}
                          style={{
                            position: 'relative',
                            zIndex: 1,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            minWidth: 0,
                            height: 38,
                            padding: 3,
                            border: 0,
                            borderRadius: 9,
                            background: 'transparent',
                            cursor: disabled ? 'not-allowed' : 'pointer',
                            opacity: disabled ? 0.45 : 1,
                            transition: 'transform 180ms ease, opacity 180ms ease',
                            transform: selected ? 'scale(1.04)' : 'scale(1)',
                          }}
                        >
                          {option.kind === 'preset' ? (
                            <span
                              aria-hidden="true"
                              style={{
                                width: 23,
                                height: 23,
                                borderRadius: 7,
                                border: selected ? '2px solid #7c3aed' : '1px solid rgba(31, 41, 55, 0.14)',
                                background: option.css,
                                boxShadow: selected ? '0 0 0 2px rgba(124, 58, 237, 0.12)' : 'none',
                                transition: 'border-color 180ms ease, box-shadow 180ms ease',
                              }}
                            />
                          ) : option.kind === 'character_picture' ? (
                            characterPictureUrl ? (
                              <img
                                src={characterPictureUrl}
                                alt=""
                                style={{
                                  width: 23,
                                  height: 23,
                                  borderRadius: '50%',
                                  objectFit: 'cover',
                                  border: selected ? '2px solid #7c3aed' : '1px solid rgba(31, 41, 55, 0.14)',
                                }}
                              />
                            ) : (
                              <i className="bi bi-person-circle" aria-hidden="true" style={{ fontSize: '1.2rem', color: '#9ca3af' }} />
                            )
                          ) : option.url ? (
                            <img
                              src={option.url}
                              alt=""
                              style={{
                                width: 23,
                                height: 23,
                                borderRadius: option.kind === 'custom_upload' ? 7 : '50%',
                                objectFit: 'cover',
                                border: selected ? '2px solid #7c3aed' : '1px solid rgba(31, 41, 55, 0.14)',
                              }}
                            />
                          ) : (
                            <i
                              className="bi bi-cloud-arrow-up"
                              aria-hidden="true"
                              style={{ fontSize: '1rem', color: selected ? '#7c3aed' : '#6b7280' }}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <div style={{ position: 'relative', height: 36, marginTop: 7 }}>
                    <div
                      aria-live="polite"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: `${((selectedIndex + 0.5) / backgroundOptions.length) * 100}%`,
                        transform: 'translateX(-50%)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: 'max-content',
                        maxWidth: '100%',
                        minHeight: 24,
                        padding: '0 9px',
                        border: '1px solid #e5e7eb',
                        borderRadius: 7,
                        background: '#fff',
                        boxShadow: '0 2px 6px rgba(31, 41, 55, 0.08)',
                        textAlign: 'center',
                        color: '#6b7280',
                        fontSize: '0.72rem',
                        fontWeight: 600,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        transition: 'left 320ms cubic-bezier(0.2, 0.8, 0.2, 1)',
                      }}
                    >
                      <span
                        aria-hidden="true"
                        style={{
                          position: 'absolute',
                          top: -5,
                          left: '50%',
                          width: 8,
                          height: 8,
                          borderTop: '1px solid #e5e7eb',
                          borderLeft: '1px solid #e5e7eb',
                          background: '#fff',
                          transform: 'translateX(-50%) rotate(45deg)',
                        }}
                      />
                      {selectedOption?.label}
                    </div>
                  </div>
                  <input
                    ref={wallpaperUploadInputRef}
                    type="file"
                    accept="image/*"
                    aria-label="上传聊天背景图片"
                    style={{ display: 'none' }}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = '';
                      if (file) {
                        const url = URL.createObjectURL(file);
                        applyWallpaperSelection({ id: 'custom_upload', url });
                      }
                    }}
                  />
                </>
              );
            })()}

            {/* Character upload (creator's background) */}
            {wallpaper.id === 'character_upload' && wallpaper.url && (
              <div>
                <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#374151', marginBottom: 8 }}>
                  作者上传上传的背景
                </div>
                <div style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', border: '1px solid #e5e7eb' }}>
                  <img src={wallpaper.url} alt="作者背景" style={{ width: '100%', height: 80, objectFit: 'cover', display: 'block' }} />
                </div>
              </div>
            )}

            {/* Upload section */}
            {wallpaper.id === 'custom_upload' && (
              <div>
                {wallpaper.url ? (
                  <div style={{ position: 'relative', borderRadius: 10, overflow: 'hidden', border: '1px solid #e5e7eb' }}>
                    <img src={wallpaper.url} alt="背景" style={{ width: '100%', height: 80, objectFit: 'cover', display: 'block' }} />
                    <button
                      type="button"
                      onClick={() => applyWallpaperSelection({ id: 'none', url: null })}
                      style={{
                        position: 'absolute', top: 4, right: 4,
                        width: 20, height: 20, borderRadius: '50%',
                        border: 'none', background: 'rgba(0,0,0,0.5)', color: '#fff',
                        fontSize: '0.7rem', cursor: 'pointer',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                      }}
                    >
                      ×
                    </button>
                  </div>
                ) : <div style={{ fontSize: '0.72rem', color: '#6b7280', textAlign: 'center' }}>选择图片以应用自定义背景</div>}
                <div style={{ fontSize: '0.68rem', color: '#9ca3af', textAlign: 'center', marginTop: 6 }}>
                  仅当前会话有效，离开后恢复默认背景
                </div>
              </div>
            )}
          </div>

        <PinnedMemoryManager
          chatState={chatState}
          selectedCharacter={selectedCharacter}
          maxPinnedMemories={maxPinnedMemories}
          onJumpToPinnedMemory={onJumpToPinnedMemory}
          onUnpinMemory={onUnpinMemory}
          onAddMemory={onAddMemory}
          onUpdateMemory={onUpdateMemory}
          onDeleteManualMemory={onDeleteManualMemory}
          isMobile={isMobile}
        />

        {(modeChatHistory.length > 0 || isCharacterMode) && (
          <div style={{ marginBottom: 24 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <h6 style={{ fontWeight: 700, margin: 0, fontSize: '1.02rem', color: '#2f2b3d' }}>对话历史</h6>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {isCharacterMode && (
                  <>
                    <input
                      ref={importChatInputRef}
                      type="file"
                      onChange={handleImportChatFile}
                      style={{ display: 'none' }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary"
                      onClick={() => importChatInputRef.current?.click()}
                      disabled={importingChat}
                      title="导入 JSONL 对话"
                      aria-label="导入 JSONL 对话"
                    >
                      {importingChat ? (
                        <><span className="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>导入中</>
                      ) : (
                        <><i className="bi bi-upload me-1"></i>导入</>
                      )}
                    </button>
                  </>
                )}
                <SecondaryButton
                  type="button"
                  isMobile={isMobile}
                  onClick={() => setShowChatHistory(!showChatHistory)}
                >
                  {showChatHistory ? '隐藏' : '显示'}
                </SecondaryButton>
              </div>
            </div>
            {showChatHistory && (
              <div style={{ maxHeight: 220, overflowY: 'auto', borderRadius: 12, background: '#f8f7fc', padding: 8, border: '1px solid #ece9f4' }}>
                {modeChatHistory.length === 0 && (
                  <div style={{ padding: '0.5rem', color: '#8b859d', fontSize: '0.85rem', textAlign: 'center' }}>
                    暂无对话记录
                  </div>
                )}
                {modeChatHistory.map((chat) => (
                    <div
                      key={chat.chat_id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '0.5rem 0.75rem',
                        borderRadius: 10,
                        border: selectedChat?.chat_id === chat.chat_id ? '1px solid #d8d0ec' : '1px solid #ece9f4',
                        background: selectedChat?.chat_id === chat.chat_id ? 'rgba(220, 208, 245, 0.42)' : '#fff',
                        color: selectedChat?.chat_id === chat.chat_id ? '#4a3f67' : '#2f2b3d',
                        marginBottom: 4,
                        cursor: 'pointer',
                        fontWeight: 500,
                        fontSize: '0.94rem',
                        transition: 'background 0.16s ease, color 0.16s ease, border-color 0.16s ease',
                      }}
                      onMouseEnter={(e) => {
                        if (selectedChat?.chat_id !== chat.chat_id) {
                          e.currentTarget.style.background = '#f2eff9';
                          e.currentTarget.style.borderColor = '#e3ddf0';
                        }
                      }}
                      onMouseLeave={(e) => {
                        if (selectedChat?.chat_id !== chat.chat_id) {
                          e.currentTarget.style.background = '#fff';
                          e.currentTarget.style.borderColor = '#ece9f4';
                        }
                      }}
                      onClick={() => loadChat(chat)}
                    >
                      {editingChatId === chat.chat_id ? (
                        <div style={{ display: 'flex', alignItems: 'center', width: '100%' }}>
                          <input
                            type="text"
                            className="form-control form-control-sm me-2"
                            value={newTitle}
                            onChange={(e) => setNewTitle(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleRename(chat.chat_id, chat.title);
                              if (e.key === 'Escape') setEditingChatId(null);
                            }}
                            autoFocus
                            style={{ flex: 1, borderRadius: 8, border: '1.5px solid #e9ecef', fontSize: '0.98rem' }}
                          />
                          <button
                            className="btn btn-sm btn-success"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRename(chat.chat_id, chat.title);
                            }}
                          >
                            <i className="bi bi-check"></i>
                          </button>
                          <button
                            className="btn btn-sm btn-danger ms-1"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingChatId(null);
                            }}
                          >
                            <i className="bi bi-x"></i>
                          </button>
                        </div>
                      ) : (
                        <>
                          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
                            <span style={{ display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {chat.title || chat.messages.find(m => m.role === 'user')?.content || '新对话'}
                            </span>
                            {isSceneMode && chat.character_name && (
                              <span style={{ display: 'block', fontSize: '0.75rem', color: '#9d8ec0', fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 1 }}>
                                {chat.character_name}
                              </span>
                            )}
                          </span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <small style={{ color: selectedChat?.chat_id === chat.chat_id ? '#6b6186' : '#8b859d', fontWeight: 500 }}>
                              {new Date(chat.last_updated).toLocaleDateString()}
                            </small>
                            <div
                              className="dropdown"
                              ref={(element) => {
                                if (element) chatMenuRefs.current.set(chat.chat_id, element);
                                else chatMenuRefs.current.delete(chat.chat_id);
                              }}
                            >
                              <button
                                className="btn btn-sm btn-link text-muted p-0"
                                onClick={(e) => toggleMenu(chat.chat_id, e)}
                                style={{ position: 'relative', zIndex: menuOpenId === chat.chat_id ? 1000 : 'auto', color: selectedChat?.chat_id === chat.chat_id ? '#6b6186' : '#8b859d' }}
                              >
                                <i className="bi bi-three-dots-vertical"></i>
                              </button>
                              {menuOpenId === chat.chat_id && (
                                <div
                                  className="dropdown-menu show"
                                  style={{
                                    position: 'fixed',
                                    right: '1rem',
                                    zIndex: 9999,
                                    minWidth: '120px',
                                    border: '1px solid #ebe8f3',
                                    borderRadius: 10,
                                    boxShadow: '0 8px 16px rgba(73, 59, 106, 0.12)'
                                  }}
                                >
                                  <button
                                    className="dropdown-item"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setNewTitle(chat.title || '');
                                      setEditingChatId(chat.chat_id);
                                      setMenuOpenId(null);
                                    }}
                                  >
                                    <i className="bi bi-pencil me-2"></i> 重命名
                                  </button>
                                  <button
                                    className="dropdown-item text-danger"
                                    aria-disabled={!canDeleteChat}
                                    title={canDeleteChat ? undefined : '至少保留一个会话'}
                                    style={canDeleteChat ? undefined : { cursor: 'not-allowed', opacity: 0.5 }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (!canDeleteChat) {
                                        toast.show('至少保留一个会话。', { type: 'info' });
                                        setMenuOpenId(null);
                                        return;
                                      }
                                      handleDelete(chat.chat_id);
                                      setMenuOpenId(null);
                                    }}
                                  >
                                    <i className="bi bi-trash me-2"></i> 删除
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
            </>
          )}

        {activeTab === 'advanced' && (
          <>
            {/* Model & Context Window — available to all users */}
            <div style={{ marginBottom: 4 }}>
              <div style={{
                background: '#f5f6fa',
                borderRadius: '0.9rem',
                padding: '0.9rem',
                border: '1px solid rgba(24, 25, 26, 0.08)',
              }}>
                <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#444', marginBottom: 10 }}>
                  模型配置
                </div>

                <label style={{ fontSize: '0.76rem', color: '#666', display: 'block', marginBottom: 4 }}>
                  模型
                  <InfoHint text="选择语言模型。`deepseek-v4-pro` 更适合通用角色扮演；`deepseek-v4-flash` 回复更快。" />
                </label>
                <ModelSelect
                  className="form-select form-select-sm"
                  value={advancedChatConfig?.model || 'deepseek-v4-flash'}
                  onChange={handleModelChange}
                  style={{ marginBottom: 10, borderRadius: 8 }}
                />

                <label style={{ fontSize: '0.76rem', color: '#666', display: 'block', marginBottom: 4 }}>
                  界面偏好
                  <InfoHint text="选择消息展示方式。气泡模式使用消息气泡；简洁模式为类似 GPT 的纯文本排版。" />
                </label>
                <select
                  className="form-select form-select-sm"
                  value={advancedChatConfig?.interface_preference || 'bubbles'}
                  onChange={(e) => setAdvancedChatConfig((prev) => ({ ...prev, interface_preference: e.target.value }))}
                  style={{ marginBottom: 8, borderRadius: 8 }}
                >
                  <option value="bubbles">气泡模式</option>
                  <option value="clean">简洁模式</option>
                </select>
              </div>
            </div>

            {/* Sampling Params */}
            <div style={{ marginBottom: 16, marginTop: 4 }}>
              <div style={{
                background: '#f5f6fa',
                borderRadius: '0.9rem',
                padding: '0.9rem',
                border: '1px solid rgba(24, 25, 26, 0.08)',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
                  <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#444' }}>
                    采样参数
                  </span>
                  <button
                    type="button"
                    onClick={resetGenerationParams}
                    disabled={!hasGenerationParamOverride(advancedChatConfig)}
                    title="所有采样参数改回模型默认值（不向模型发送这些参数）"
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: hasGenerationParamOverride(advancedChatConfig) ? '#6b7280' : '#c4c8cf',
                      fontSize: '0.76rem',
                      padding: 0,
                      cursor: hasGenerationParamOverride(advancedChatConfig) ? 'pointer' : 'default',
                      textDecoration: hasGenerationParamOverride(advancedChatConfig) ? 'underline' : 'none',
                    }}
                  >
                    默认
                  </button>
                </div>

                <GenerationParamSlider
                  label="温度"
                  hint={<InfoHint text="控制随机性。值越低越稳定可预测；值越高越有创意和变化。默认跟随所选模型自身的配置。" />}
                  {...getGenerationParamSpec(advancedChatConfig?.model, 'temperature')}
                  value={advancedChatConfig?.temperature}
                  onChange={(next) => updateConfig('temperature', next)}
                  className="mb-3"
                  labelStyle={{ fontSize: '0.76rem', color: '#666', marginBottom: 4 }}
                />

                {showTopP && (
                  <GenerationParamSlider
                    label="Top P"
                    hint={<InfoHint text="核采样范围。值越低可选词更集中、回复更收敛；值越高表达更发散多样。一般不建议与 Temperature 同时调节。默认跟随所选模型自身的配置。" />}
                    {...getGenerationParamSpec(advancedChatConfig?.model, 'top_p')}
                    value={advancedChatConfig?.top_p}
                    onChange={(next) => updateConfig('top_p', next)}
                    className="mb-3"
                    labelStyle={{ fontSize: '0.76rem', color: '#666', marginBottom: 4 }}
                  />
                )}

                <label style={{ fontSize: '0.76rem', color: '#666', display: 'block', marginBottom: 4 }}>
                  最大输出 Token: {formatParamValue(advancedChatConfig?.max_tokens)}
                  <InfoHint text="单次回复的最大长度。默认跟随所选模型自身的配置，选择具体档位才会限制长度。" />
                </label>
                <select
                  className="form-select form-select-sm"
                  value={isGenerationParamSet(advancedChatConfig?.max_tokens) ? normalizeTokenTierValue(advancedChatConfig?.model || 'deepseek-v4-flash', advancedChatConfig?.max_tokens) : 'default'}
                  onChange={(e) => setAdvancedChatConfig((prev) => ({
                    ...prev,
                    max_tokens: e.target.value === 'default' ? null : Number(e.target.value),
                  }))}
                  style={{ marginBottom: 10, borderRadius: 8 }}
                >
                  <option value="default">跟随模型默认</option>
                  {selectedTokenTiers.map((tier) => (
                    <option key={tier.value} value={tier.value}>
                      {tier.label} ({tier.value})
                    </option>
                  ))}
                </select>

                {showPresencePenalty && (
                  <GenerationParamSlider
                    label="存在惩罚"
                    hint={<InfoHint text="鼓励引入新内容。值越高，越不容易反复围绕同一主题。默认跟随所选模型自身的配置。" />}
                    {...getGenerationParamSpec(advancedChatConfig?.model, 'presence_penalty')}
                    value={advancedChatConfig?.presence_penalty}
                    onChange={(next) => updateConfig('presence_penalty', next)}
                    className="mb-3"
                    labelStyle={{ fontSize: '0.76rem', color: '#666', marginBottom: 4 }}
                    inputClassName="form-range"
                  />
                )}

                {showFrequencyPenalty && (
                  <GenerationParamSlider
                    label="频率惩罚"
                    hint={<InfoHint text="抑制重复用词。值越高，越能减少词语和句式重复。默认跟随所选模型自身的配置。" />}
                    {...getGenerationParamSpec(advancedChatConfig?.model, 'frequency_penalty')}
                    value={advancedChatConfig?.frequency_penalty}
                    onChange={(next) => updateConfig('frequency_penalty', next)}
                    className="mb-3"
                    labelStyle={{ fontSize: '0.76rem', color: '#666', marginBottom: 4 }}
                    inputClassName="form-range"
                  />
                )}

                <div style={{ fontSize: '0.72rem', color: '#888', lineHeight: 1.4 }}>
                  未设置的参数不会发送给模型，由模型按自身默认值生成。修改后会立即用于当前聊天请求。
                  {hiddenParamLabels && ` 当前模型不支持${hiddenParamLabels}，对应选项已隐藏。`}
                </div>
              </div>

              {/* Time awareness — prompt-only local clock stamp */}
              <div style={{
                background: '#f5f6fa',
                borderRadius: '0.9rem',
                padding: '0.9rem',
                border: '1px solid rgba(24, 25, 26, 0.08)',
                marginTop: 8,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#444' }}>
                    时间感知
                  </span>
                  <div className="form-check form-switch mb-0" style={{ paddingLeft: 0 }}>
                    <input
                      className="form-check-input"
                      type="checkbox"
                      role="switch"
                      id="timeAwarenessToggle"
                      checked={advancedChatConfig?.time_awareness !== false}
                      onChange={(e) => setAdvancedChatConfig((prev) => ({ ...prev, time_awareness: e.target.checked }))}
                      style={{ width: '2.5em', height: '1.4em', cursor: 'pointer' }}
                    />
                  </div>
                </div>
                <div style={{ fontSize: '0.72rem', color: '#888', lineHeight: 1.4, marginTop: 6 }}>
                  让角色知道当前时间。
                </div>
              </div>
            </div>
          </>
        )}
            </aside>
            {/* Sticky footer for save/reset buttons */}
            {activeTab === 'advanced' && (
              <div style={{
                flexShrink: 0,
                padding: '0.75rem 1.2rem',
                borderTop: '1px solid #e9ecef',
                background: 'rgba(255, 255, 255, 0.98)',
                backdropFilter: 'blur(8px)',
                display: 'flex',
                justifyContent: 'flex-end',
                gap: 8,
              }}>
                <button
                  type="button"
                  className="btn btn-sm btn-outline-secondary"
                  onClick={onResetAdvancedChatConfig}
                  disabled={!selectedCharacter}
                  style={{ borderRadius: 8 }}
                >
                  恢复默认
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={handleSaveWithDirty}
                  disabled={!selectedCharacter || !isDirty}
                  style={{ borderRadius: 8, background: '#7c3aed', borderColor: '#7c3aed' }}
                >
                  保存
                </button>
              </div>
            )}
      </>
    );

  return (
    <>
      {isMobile ? (
        createPortal(
          <>
            {/* Overlay for mobile CharacterSidebar */}
            {characterSidebarVisible && (
              <div
                onClick={() => onToggleCharacterSidebar()}
                style={{
                  position: 'fixed',
                  top: 0,
                  left: 0,
                  width: '100vw',
                  bottom: 0,
                  background: 'rgba(0,0,0,0.3)',
                  zIndex: 999,
                  cursor: 'pointer',
                  touchAction: 'manipulation',
                }}
              />
            )}
            <div style={mobileSidebarStyle}>{sidebarBody}</div>
          </>,
          document.body,
        )
      ) : (
        <div style={desktopSidebarStyle}>
          <div style={desktopSidebarInnerStyle}>{sidebarBody}</div>
        </div>
      )}
      {/* Content Report Modal via portal */}
      <ContentReportModal
        show={showProblemReport}
        onClose={() => setShowProblemReport(false)}
        targetType={isCharacterMode ? 'character' : isSceneMode ? 'scene' : null}
        targetId={isCharacterMode ? selectedCharacter?.id : isSceneMode ? selectedScene?.id : null}
        targetName={isCharacterMode ? selectedCharacter?.name : isSceneMode ? selectedScene?.name : null}
      />
    </>
  );
}, (previousProps, nextProps) => {
  const previousKeys = Object.keys(previousProps);
  const nextKeys = Object.keys(nextProps);
  return previousKeys.length === nextKeys.length && previousKeys.every((key) => (
    key === 'selectedChat'
      ? previousProps.selectedChat?.chat_id === nextProps.selectedChat?.chat_id
      : Object.is(previousProps[key], nextProps[key])
  ));
});

export default CharacterSidebar;
