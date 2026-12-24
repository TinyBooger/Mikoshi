import { useCallback } from 'react';
import { useToast } from '../components/ToastProvider';
import {
  MAX_PINNED_MEMORIES,
  MAX_PINNED_MEMORY_LENGTH,
  normalizeChatEntry,
  normalizeManualMemories,
  updateChatEntryBranchMessages,
} from '../utils/chatHelpers';

const normalizeMemoryContent = (content) => (
  typeof content === 'string'
    ? content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
    : ''
);

const createError = async (response, fallback) => {
  const payload = await response.json().catch(() => null);
  const error = new Error(
    payload?.error === 'MEMORY_PIN_LIMIT_REACHED'
      ? `每个对话最多可使用 ${MAX_PINNED_MEMORIES} 个记忆槽。`
      : payload?.message || fallback
  );
  error.code = payload?.error;
  return error;
};

/**
 * Hook for pinned-memory state: pinning transcript messages, plus creating,
 * editing and deleting editable memory copies. All writes are persisted to the
 * backend and mirrored into the selected chat's active branch.
 */
export function usePinnedMemories({
  selectedChatRef,
  updateSelectedChatRef,
  chatState,
  sessionToken,
}) {
  const toast = useToast();

  const isViewingSnapshot = useCallback((chatSnapshot) => {
    const currentChat = selectedChatRef.current;
    return (
      !!chatSnapshot
      && currentChat?.chat_id === chatSnapshot.chat_id
      && (currentChat.active_branch_id || '') === (chatSnapshot.active_branch_id || '')
    );
  }, [selectedChatRef]);

  const getBranchLists = useCallback((chatSnapshot) => {
    const normalized = normalizeChatEntry(selectedChatRef.current);
    const branch = normalized?.branches?.find(
      (item) => item.branch_id === chatSnapshot.active_branch_id,
    );
    return {
      pinnedMessages: Array.isArray(branch?.pinned_messages) ? branch.pinned_messages : [],
      manualMemories: normalizeManualMemories(branch?.manual_memories),
    };
  }, [selectedChatRef]);

  const updateBranchLists = useCallback((chatSnapshot, patch) => {
    updateSelectedChatRef((prev) => {
      if (!prev) return prev;
      const normalized = normalizeChatEntry(prev);
      const branch = normalized?.branches?.find(
        (item) => item.branch_id === chatSnapshot.active_branch_id,
      );
      if (!branch) return prev;
      const nextExtra = {};
      for (const [key, value] of Object.entries(patch)) {
        const currentList = Array.isArray(branch[key]) ? branch[key] : [];
        nextExtra[key] = typeof value === 'function' ? value(currentList) : value;
      }
      return updateChatEntryBranchMessages(
        prev,
        chatSnapshot.active_branch_id,
        branch.messages || [],
        nextExtra,
        normalized.active_branch_id === chatSnapshot.active_branch_id,
      );
    });
  }, [updateSelectedChatRef]);

  const requireSavedChat = useCallback((emptyMessage) => {
    const chatSnapshot = selectedChatRef.current;
    if (!chatSnapshot?.chat_id) {
      toast.show(emptyMessage, { type: 'warning' });
      return null;
    }
    return chatSnapshot;
  }, [selectedChatRef, toast]);

  const validateContent = useCallback((rawContent) => {
    const content = normalizeMemoryContent(rawContent);
    if (!content) {
      toast.show('请输入记忆槽内容。', { type: 'warning' });
      return null;
    }
    if (content.length > MAX_PINNED_MEMORY_LENGTH) {
      toast.show(`每个记忆槽最多 ${MAX_PINNED_MEMORY_LENGTH} 个字符。`, { type: 'warning' });
      return null;
    }
    return content;
  }, [toast]);

  const persistPinnedMessage = useCallback(async (message, isPinned, chatSnapshot) => {
    if (!chatSnapshot?.chat_id) return;
    if (!message?.message_id) return;

    const response = await fetch(`${window.API_BASE_URL}/api/chat/pin-message`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': sessionToken,
      },
      body: JSON.stringify({
        chat_id: chatSnapshot.chat_id,
        branch_id: chatSnapshot.active_branch_id,
        message_id: message.message_id,
        is_pinned: !!isPinned,
        message_role: message.role,
        message_content: message.content,
      }),
    });

    if (!response.ok) {
      throw await createError(response, 'Failed to update pinned memory');
    }
  }, [sessionToken]);

  const handleTogglePin = useCallback(async (messageId, nextPinnedState, { silentSuccess = false } = {}) => {
    const messages = chatState.get('messages');
    const storedPinnedMessages = chatState.get('storedPinnedMessages') || [];
    const storedManualMemories = chatState.get('storedManualMemories') || [];
    // Prefer the server-provided list: it carries edited memory text and pins
    // that sit above the loaded message window.
    const targetMessage = storedPinnedMessages.find((m) => m?.message_id === messageId)
      || messages.find((m) => m?.message_id === messageId);
    if (!targetMessage) return false;

    const chatSnapshot = requireSavedChat('请先发送一条消息保存对话，再使用记忆槽。');
    if (!chatSnapshot) return false;

    const previousPinnedState = !!targetMessage.is_pinned;
    if (nextPinnedState && !previousPinnedState) {
      const pinnedIds = new Set([
        ...messages.filter((m) => m?.role !== 'system' && m?.is_pinned).map((m) => m?.message_id),
        ...storedPinnedMessages.map((m) => m?.message_id),
      ]);
      if (pinnedIds.size + storedManualMemories.length >= MAX_PINNED_MEMORIES) {
        toast.show(
          `每个对话最多可使用 ${MAX_PINNED_MEMORIES} 个记忆槽。`,
          { type: 'warning' }
        );
        return false;
      }
    }

    const withPinnedState = (message) => {
      if (!message || typeof message !== 'object') return message;
      if (message.message_id !== messageId) return message;
      return { ...message, is_pinned: nextPinnedState };
    };
    const previousStoredList = Array.isArray(chatState.get('storedPinnedMessages'))
      ? chatState.get('storedPinnedMessages')
      : [];
    const previousBranchPinned = getBranchLists(chatSnapshot).pinnedMessages;

    chatState.set('messages', (previousMessages) => previousMessages.map(withPinnedState));
    chatState.set('storedPinnedMessages', (previousMessages) => {
      const list = Array.isArray(previousMessages) ? previousMessages : [];
      if (nextPinnedState) {
        if (list.some((m) => m?.message_id === messageId)) return list.map(withPinnedState);
        return [...list, { ...targetMessage, is_pinned: true }];
      }
      return list.filter((m) => m?.message_id !== messageId);
    });
    updateBranchLists(chatSnapshot, {
      pinned_messages: (pinnedMessages) => (
        nextPinnedState
          ? (pinnedMessages.some((m) => m?.message_id === messageId)
            ? pinnedMessages.map((m) => (m?.message_id === messageId ? { ...m, is_pinned: true } : m))
            : [...pinnedMessages, { ...targetMessage, is_pinned: true }])
          : pinnedMessages.filter((m) => m?.message_id !== messageId)
      ),
    });

    try {
      await persistPinnedMessage(targetMessage, nextPinnedState, chatSnapshot);
      if (!silentSuccess) {
        toast.show(
          nextPinnedState
            ? '已存入记忆槽，将始终保留在上下文中。'
            : '已从记忆槽中移除。',
          { type: 'success' }
        );
      }
      return true;
    } catch (error) {
      if (isViewingSnapshot(chatSnapshot)) {
        chatState.set('messages', (previousMessages) => previousMessages.map((message) => {
          if (!message || typeof message !== 'object') return message;
          if (message.message_id !== messageId) return message;
          return { ...message, is_pinned: previousPinnedState };
        }));
        chatState.set('storedPinnedMessages', previousStoredList);
        updateBranchLists(chatSnapshot, { pinned_messages: previousBranchPinned });
      }
      toast.show(error.message || '更新记忆槽失败。', { type: 'error' });
      return false;
    }
  }, [chatState, getBranchLists, isViewingSnapshot, persistPinnedMessage, requireSavedChat, toast, updateBranchLists]);

  const handleAddManualMemory = useCallback(async (rawContent) => {
    const content = validateContent(rawContent);
    if (!content) return false;

    const chatSnapshot = requireSavedChat('请先发送一条消息保存对话，再添加记忆槽。');
    if (!chatSnapshot) return false;

    const storedPinnedMessages = chatState.get('storedPinnedMessages') || [];
    const storedManualMemories = chatState.get('storedManualMemories') || [];
    const messages = chatState.get('messages');
    const pinnedIds = new Set([
      ...messages.filter((m) => m?.role !== 'system' && m?.is_pinned).map((m) => m?.message_id),
      ...storedPinnedMessages.map((m) => m?.message_id),
    ]);
    if (pinnedIds.size + storedManualMemories.length >= MAX_PINNED_MEMORIES) {
      toast.show(`每个对话最多可使用 ${MAX_PINNED_MEMORIES} 个记忆槽。`, { type: 'warning' });
      return false;
    }

    const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const optimisticMemory = {
      memory_id: tempId,
      role: 'memory',
      content,
      is_manual: true,
    };
    const previousStoredList = Array.isArray(chatState.get('storedManualMemories'))
      ? chatState.get('storedManualMemories')
      : [];
    const previousBranchManual = getBranchLists(chatSnapshot).manualMemories;

    chatState.set('storedManualMemories', (previous) => [...(Array.isArray(previous) ? previous : []), optimisticMemory]);
    updateBranchLists(chatSnapshot, {
      manual_memories: (manualMemories) => [...normalizeManualMemories(manualMemories), optimisticMemory],
    });

    try {
      const response = await fetch(`${window.API_BASE_URL}/api/chat/memories`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': sessionToken,
        },
        body: JSON.stringify({
          chat_id: chatSnapshot.chat_id,
          branch_id: chatSnapshot.active_branch_id,
          content,
        }),
      });
      if (!response.ok) {
        throw await createError(response, '添加记忆槽失败。');
      }
      const payload = await response.json();
      const savedMemory = payload?.memory || { ...optimisticMemory, memory_id: tempId };
      if (isViewingSnapshot(chatSnapshot)) {
        chatState.set('storedManualMemories', (previous) => (
          (Array.isArray(previous) ? previous : []).map((memory) => (
            memory?.memory_id === tempId ? savedMemory : memory
          ))
        ));
        updateBranchLists(chatSnapshot, {
          manual_memories: (manualMemories) => normalizeManualMemories(manualMemories).map((memory) => (
            memory.memory_id === tempId ? savedMemory : memory
          )),
        });
      }
      toast.show('已添加到记忆槽，后续回复将参考它。', { type: 'success' });
      return true;
    } catch (error) {
      if (isViewingSnapshot(chatSnapshot)) {
        chatState.set('storedManualMemories', previousStoredList);
        updateBranchLists(chatSnapshot, { manual_memories: previousBranchManual });
      }
      toast.show(error.message || '添加记忆槽失败。', { type: 'error' });
      return false;
    }
  }, [chatState, getBranchLists, isViewingSnapshot, requireSavedChat, sessionToken, toast, updateBranchLists, validateContent]);

  const handleUpdateMemory = useCallback(async (memoryId, rawContent) => {
    const content = validateContent(rawContent);
    if (!content) return false;

    const chatSnapshot = requireSavedChat('请先发送一条消息保存对话，再编辑记忆槽。');
    if (!chatSnapshot) return false;

    const storedPinnedMessages = chatState.get('storedPinnedMessages') || [];
    const storedManualMemories = chatState.get('storedManualMemories') || [];
    const messages = chatState.get('messages');
    const manualTarget = storedManualMemories.find((memory) => memory?.memory_id === memoryId);
    const pinnedTarget = storedPinnedMessages.find((message) => message?.message_id === memoryId)
      || messages.find((message) => message?.message_id === memoryId && message?.is_pinned);
    if (!manualTarget && !pinnedTarget) return false;

    const previousStoredPinned = Array.isArray(chatState.get('storedPinnedMessages'))
      ? chatState.get('storedPinnedMessages')
      : [];
    const previousStoredManual = Array.isArray(chatState.get('storedManualMemories'))
      ? chatState.get('storedManualMemories')
      : [];
    const previousBranch = getBranchLists(chatSnapshot);

    const editedMemory = { ...manualTarget, content };
    const editedPinned = { ...pinnedTarget, content, is_pinned: true, is_memory_edited: true };

    if (manualTarget) {
      chatState.set('storedManualMemories', (previous) => (
        (Array.isArray(previous) ? previous : []).map((memory) => (
          memory?.memory_id === memoryId ? editedMemory : memory
        ))
      ));
      updateBranchLists(chatSnapshot, {
        manual_memories: (manualMemories) => normalizeManualMemories(manualMemories).map((memory) => (
          memory.memory_id === memoryId ? editedMemory : memory
        )),
      });
    } else {
      chatState.set('storedPinnedMessages', (previous) => {
        const list = Array.isArray(previous) ? previous : [];
        return list.some((message) => message?.message_id === memoryId)
          ? list.map((message) => (message?.message_id === memoryId ? editedPinned : message))
          : [...list, editedPinned];
      });
      updateBranchLists(chatSnapshot, {
        pinned_messages: (pinnedMessages) => (
          pinnedMessages.some((message) => message?.message_id === memoryId)
            ? pinnedMessages.map((message) => (message?.message_id === memoryId ? editedPinned : message))
            : [...pinnedMessages, editedPinned]
        ),
      });
    }

    try {
      const response = await fetch(`${window.API_BASE_URL}/api/chat/memories/${encodeURIComponent(memoryId)}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': sessionToken,
        },
        body: JSON.stringify({
          chat_id: chatSnapshot.chat_id,
          branch_id: chatSnapshot.active_branch_id,
          content,
        }),
      });
      if (!response.ok) {
        throw await createError(response, '更新记忆槽失败。');
      }
      const payload = await response.json();
      const savedMemory = payload?.memory;
      if (savedMemory && isViewingSnapshot(chatSnapshot)) {
        if (manualTarget) {
          chatState.set('storedManualMemories', (previous) => (
            (Array.isArray(previous) ? previous : []).map((memory) => (
              memory?.memory_id === memoryId ? savedMemory : memory
            ))
          ));
          updateBranchLists(chatSnapshot, {
            manual_memories: (manualMemories) => normalizeManualMemories(manualMemories).map((memory) => (
              memory.memory_id === memoryId ? savedMemory : memory
            )),
          });
        } else {
          chatState.set('storedPinnedMessages', (previous) => {
            const list = Array.isArray(previous) ? previous : [];
            return list.some((message) => message?.message_id === memoryId)
              ? list.map((message) => (message?.message_id === memoryId ? savedMemory : message))
              : [...list, savedMemory];
          });
          updateBranchLists(chatSnapshot, {
            pinned_messages: (pinnedMessages) => (
              pinnedMessages.some((message) => message?.message_id === memoryId)
                ? pinnedMessages.map((message) => (message?.message_id === memoryId ? savedMemory : message))
                : [...pinnedMessages, savedMemory]
            ),
          });
        }
      }
      toast.show('记忆槽已更新，后续回复将使用新内容。', { type: 'success' });
      return true;
    } catch (error) {
      if (isViewingSnapshot(chatSnapshot)) {
        chatState.set('storedPinnedMessages', previousStoredPinned);
        chatState.set('storedManualMemories', previousStoredManual);
        updateBranchLists(chatSnapshot, {
          pinned_messages: previousBranch.pinnedMessages,
          manual_memories: previousBranch.manualMemories,
        });
      }
      toast.show(error.message || '更新记忆槽失败。', { type: 'error' });
      return false;
    }
  }, [chatState, getBranchLists, isViewingSnapshot, requireSavedChat, sessionToken, toast, updateBranchLists, validateContent]);

  const handleRemoveManualMemory = useCallback(async (memoryId) => {
    const chatSnapshot = requireSavedChat('请先发送一条消息保存对话，再删除记忆槽。');
    if (!chatSnapshot) return false;

    const storedManualMemories = chatState.get('storedManualMemories') || [];
    const target = storedManualMemories.find((memory) => memory?.memory_id === memoryId);
    if (!target) return false;

    const previousStoredManual = Array.isArray(chatState.get('storedManualMemories'))
      ? chatState.get('storedManualMemories')
      : [];
    const previousBranchManual = getBranchLists(chatSnapshot).manualMemories;

    chatState.set('storedManualMemories', (previous) => (
      (Array.isArray(previous) ? previous : []).filter((memory) => memory?.memory_id !== memoryId)
    ));
    updateBranchLists(chatSnapshot, {
      manual_memories: (manualMemories) => normalizeManualMemories(manualMemories).filter(
        (memory) => memory.memory_id !== memoryId,
      ),
    });

    try {
      const params = new URLSearchParams({
        chat_id: chatSnapshot.chat_id,
        branch_id: chatSnapshot.active_branch_id || '',
      });
      const response = await fetch(
        `${window.API_BASE_URL}/api/chat/memories/${encodeURIComponent(memoryId)}?${params.toString()}`,
        {
          method: 'DELETE',
          headers: { 'Authorization': sessionToken },
        },
      );
      if (!response.ok) {
        throw await createError(response, '删除记忆槽失败。');
      }
      toast.show('已删除手动记忆槽。', { type: 'success' });
      return true;
    } catch (error) {
      if (isViewingSnapshot(chatSnapshot)) {
        chatState.set('storedManualMemories', previousStoredManual);
        updateBranchLists(chatSnapshot, { manual_memories: previousBranchManual });
      }
      toast.show(error.message || '删除记忆槽失败。', { type: 'error' });
      return false;
    }
  }, [chatState, getBranchLists, isViewingSnapshot, requireSavedChat, sessionToken, toast, updateBranchLists]);

  return {
    handleTogglePin,
    handleAddManualMemory,
    handleUpdateMemory,
    handleRemoveManualMemory,
  };
}
