/**
 * Pure helper functions for chat operations.
 * All functions are standalone, testable, and have zero React dependencies.
 */

export const MAX_PINNED_MEMORIES = 10;
export const MAX_PINNED_MEMORY_LENGTH = 4000;
export const DEFAULT_BRANCH_ID = 'branch_main';

// ---------------------------------------------------------------------------
// Message ID helpers
// ---------------------------------------------------------------------------

export const generateMessageId = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
};

/**
 * Local send time for a message that is not persisted yet.
 *
 * The server stamps the real time when the turn is stored, and that value wins as
 * soon as the entry is synced; this only keeps the transcript's time dividers
 * correct while a reply is still streaming.
 */
export const createLocalMessageTimestamp = () => new Date().toISOString();

export const ensureMessageIds = (messageList = []) => {
  if (!Array.isArray(messageList)) return [];
  return messageList.map((message) => {
    if (!message || typeof message !== 'object') return message;
    if (message.role === 'system') return message;
    const hasValidId = typeof message.message_id === 'string' && message.message_id.trim();
    return {
      ...message,
      message_id: hasValidId ? message.message_id : generateMessageId(),
      is_pinned: !!message.is_pinned,
    };
  });
};

export const normalizeManualMemories = (memoryList = []) => {
  if (!Array.isArray(memoryList)) return [];
  const seenIds = new Set();
  return memoryList.reduce((memories, memory) => {
    if (!memory || typeof memory !== 'object' || typeof memory.content !== 'string') return memories;
    const hasValidId = typeof memory.memory_id === 'string' && memory.memory_id.trim();
    const memoryId = hasValidId ? memory.memory_id.trim() : generateMessageId();
    if (seenIds.has(memoryId)) return memories;
    seenIds.add(memoryId);
    memories.push({
      ...memory,
      memory_id: memoryId,
      role: 'memory',
      is_manual: true,
      content: memory.content,
    });
    return memories;
  }, []);
};

// ---------------------------------------------------------------------------
// Branch helpers
// ---------------------------------------------------------------------------

export const normalizeChatBranch = (branch, index = 0) => {
  const fallbackBranchId = index === 0 ? DEFAULT_BRANCH_ID : `branch_local_${index + 1}`;
  const branchId = typeof branch?.branch_id === 'string' && branch.branch_id.trim()
    ? branch.branch_id.trim()
    : fallbackBranchId;
  const messages = ensureMessageIds(Array.isArray(branch?.messages) ? branch.messages : []);
  const storedMessageCount = Number(branch?.message_count);
  const oldestSeq = Number(branch?.oldest_seq);

  return {
    branch_id: branchId,
    parent_branch_id: typeof branch?.parent_branch_id === 'string' && branch.parent_branch_id.trim()
      ? branch.parent_branch_id.trim()
      : null,
    parent_message_id: typeof branch?.parent_message_id === 'string' && branch.parent_message_id.trim()
      ? branch.parent_message_id.trim()
      : null,
    divergent_message_id: typeof branch?.divergent_message_id === 'string' && branch.divergent_message_id.trim()
      ? branch.divergent_message_id.trim()
      : null,
    label: typeof branch?.label === 'string' && branch.label.trim()
      ? branch.label.trim()
      : (index === 0 ? 'Main' : `Branch ${index + 1}`),
    created_at: branch?.created_at || null,
    last_updated: branch?.last_updated || null,
    // The server may send only the newest messages of a long branch, so its
    // count is kept instead of being derived from the messages we hold.
    message_count: Number.isFinite(storedMessageCount)
      ? Math.max(storedMessageCount, messages.length)
      : messages.length,
    // Scrollback cursor: the server ships only the newest messages of a long
    // branch (`has_more`), and `oldest_seq` is the seq to page before.
    oldest_seq: Number.isFinite(oldestSeq) ? oldestSeq : null,
    has_more: !!branch?.has_more,
    // Pinned memories can sit far above the loaded window; the server always
    // sends them so the memory manager stays complete.
    pinned_messages: ensureMessageIds(
      Array.isArray(branch?.pinned_messages) ? branch.pinned_messages : [],
    ),
    manual_memories: normalizeManualMemories(
      Array.isArray(branch?.manual_memories) ? branch.manual_memories : [],
    ),
    messages,
  };
};

export const normalizeChatEntry = (chat) => {
  if (!chat || typeof chat !== 'object') return null;

  const sourceBranches = Array.isArray(chat.branches) && chat.branches.length > 0
    ? chat.branches
    : [{ branch_id: DEFAULT_BRANCH_ID, label: 'Main', messages: chat.messages || [] }];
  const branches = sourceBranches.map((branch, index) => normalizeChatBranch(branch, index));

  const requestedActiveBranchId = typeof chat.active_branch_id === 'string' && chat.active_branch_id.trim()
    ? chat.active_branch_id.trim()
    : branches[0]?.branch_id || DEFAULT_BRANCH_ID;
  const activeBranch = branches.find((branch) => branch.branch_id === requestedActiveBranchId) || branches[0];

  return {
    ...chat,
    branches,
    active_branch_id: activeBranch?.branch_id || DEFAULT_BRANCH_ID,
    messages: activeBranch?.messages || [],
  };
};

export const getActiveBranch = (chat) => {
  const normalized = normalizeChatEntry(chat);
  if (!normalized) return null;
  return normalized.branches.find((branch) => branch.branch_id === normalized.active_branch_id) || normalized.branches[0] || null;
};

export const updateChatEntryBranchMessages = (chatEntry, branchId, nextMessages, extraFields = {}, makeActive = true) => {
  const normalized = normalizeChatEntry(chatEntry) || normalizeChatEntry({});
  const normalizedMessages = ensureMessageIds(nextMessages);
  const nextBranchId = branchId || normalized.active_branch_id || DEFAULT_BRANCH_ID;
  let branchFound = false;

  const branches = normalized.branches.map((branch) => {
    if (branch.branch_id !== nextBranchId) return branch;
    branchFound = true;
    const storedMessageCount = Number(extraFields.message_count ?? branch.message_count);
    return {
      ...branch,
      ...extraFields,
      message_count: Math.max(
        Number.isFinite(storedMessageCount) ? storedMessageCount : 0,
        normalizedMessages.length,
      ),
      messages: normalizedMessages,
    };
  });

  const finalBranches = branchFound
    ? branches
    : [
        ...branches,
        normalizeChatBranch({
          branch_id: nextBranchId,
          label: extraFields.label,
          parent_branch_id: extraFields.parent_branch_id,
          parent_message_id: extraFields.parent_message_id,
          divergent_message_id: extraFields.divergent_message_id,
          created_at: extraFields.created_at || new Date().toISOString(),
          last_updated: extraFields.last_updated || new Date().toISOString(),
          message_count: extraFields.message_count,
          pinned_messages: extraFields.pinned_messages,
          manual_memories: extraFields.manual_memories,
          messages: normalizedMessages,
        }, branches.length),
      ];

  const activeBranchId = makeActive ? nextBranchId : normalized.active_branch_id;
  const activeBranch = finalBranches.find((branch) => branch.branch_id === activeBranchId) || finalBranches[0];

  return {
    ...normalized,
    branches: finalBranches,
    active_branch_id: activeBranch?.branch_id || nextBranchId,
    messages: activeBranch?.messages || [],
  };
};

// ---------------------------------------------------------------------------
// Fork / Branch navigation
// ---------------------------------------------------------------------------

const branchStartSeq = (branch) => (Number.isFinite(branch?.oldest_seq) ? branch.oldest_seq : 0);

// The message on the active lineage where `childBranch` leaves `parentBranch`.
// The server marks it on every branch, which stays exact even when a paged window
// no longer holds the fork message. Older payloads without the marker fall back
// to comparing complete snapshots only, so a truncated tail is never mistaken for
// the divergence point.
const resolveDivergentMessageId = (activeBranch, parentBranch, childBranch) => {
  const activeIds = new Set(
    (activeBranch?.messages || []).map((message) => message?.message_id).filter(Boolean),
  );
  const markedId = typeof childBranch?.divergent_message_id === 'string'
    ? childBranch.divergent_message_id.trim()
    : '';
  if (markedId) return activeIds.has(markedId) ? markedId : null;
  if (branchStartSeq(activeBranch) !== 0 || branchStartSeq(parentBranch) !== 0) return null;
  const parentIds = new Set(
    (parentBranch?.messages || []).map((message) => message?.message_id).filter(Boolean),
  );
  for (const message of activeBranch?.messages || []) {
    const messageId = message?.message_id;
    if (messageId && parentIds.size > 0 && !parentIds.has(messageId)) return messageId;
  }
  return null;
};

/**
 * Computes branch navigator info for each visible fork point on the active branch.
 * Returns a Map<messageId, { currentIdx, options: Branch[] }>
 *
 * Branches are snapshots, so a deep branch also contains every fork its ancestors
 * passed through. Both its own children and every ancestor split on its path get a
 * navigator; at an ancestor split the highlighted option is the direct child on
 * the path to the active branch.
 */
export const computeForkNav = (allBranches, activeBranchId) => {
  if (!Array.isArray(allBranches) || allBranches.length <= 1) return new Map();
  const activeBranch = allBranches.find((b) => b.branch_id === activeBranchId);
  if (!activeBranch) return new Map();
  const branchesById = new Map(allBranches.map((branch) => [branch.branch_id, branch]));
  const result = new Map();

  const childrenByFork = new Map();
  for (const branch of allBranches) {
    if (!branch?.parent_branch_id || !branch?.parent_message_id) continue;
    const key = `${branch.parent_branch_id}\u0000${branch.parent_message_id}`;
    const children = childrenByFork.get(key) || [];
    children.push(branch);
    childrenByFork.set(key, children);
  }

  // The active branch is the parent side of any forks made from its own messages.
  for (const [key, children] of childrenByFork) {
    const [parentBranchId, parentMessageId] = key.split('\u0000');
    if (parentBranchId === activeBranchId) {
      result.set(parentMessageId, { currentIdx: 0, options: [activeBranch, ...children] });
    }
  }

  // Walk up the ancestry: each ancestor split is a fork the active branch is on
  // one side of. The navigator belongs on this chain's replacement message.
  let childOnPath = activeBranch;
  const visited = new Set();
  while (
    childOnPath?.parent_branch_id
    && childOnPath?.parent_message_id
    && !visited.has(childOnPath.branch_id)
  ) {
    visited.add(childOnPath.branch_id);
    const parentBranch = branchesById.get(childOnPath.parent_branch_id);
    if (!parentBranch) break;
    const siblings = childrenByFork.get(
      `${childOnPath.parent_branch_id}\u0000${childOnPath.parent_message_id}`,
    ) || [childOnPath];
    const options = [parentBranch, ...siblings];
    const currentIdx = options.findIndex((branch) => branch.branch_id === childOnPath.branch_id);
    const forkMessageId = resolveDivergentMessageId(activeBranch, parentBranch, childOnPath);
    if (currentIdx >= 0 && forkMessageId && !result.has(forkMessageId)) {
      result.set(forkMessageId, { currentIdx, options });
    }
    childOnPath = parentBranch;
  }

  return result;
};

// ---------------------------------------------------------------------------
// Message preview
// ---------------------------------------------------------------------------

export const getMessagePreview = (content = '', max = 88) => {
  if (typeof content !== 'string') return '';
  const compact = content.replace(/\s+/g, ' ').trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max)}...`;
};
