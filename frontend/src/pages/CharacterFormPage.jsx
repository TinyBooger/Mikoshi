import React, { useEffect, useState, useContext, useRef, useCallback } from "react";
import { useNavigate, useParams, useLocation } from "react-router";
import FormTextField from '../components/FormTextField';
import FormTagsField from '../components/FormTagsField';
import FormPictureField from '../components/FormPictureField';
import CharCounter from '../components/CharCounter';
import ImageCropModal from '../components/ImageCropModal';
import { GREETING_FIELD_STYLE } from '../components/formStyles';
import ImageGenerateModal from '../components/ImageGenerateModal';
import { createPortal } from 'react-dom';
import { AuthContext } from '../components/AuthProvider';
import PageWrapper from '../components/PageWrapper';
import { useTranslation } from 'react-i18next';
import ConfirmModal from '../components/ConfirmModal';
import UgcPolicyModal from '../components/UgcPolicyModal';
import { useToast } from '../components/ToastProvider';
import PrimaryButton from '../components/PrimaryButton';
import { getApiErrorMessage } from '../utils/apiErrorUtils';
import { EXAMPLE_MESSAGE_MAX_LENGTH, normalizeExampleMessage } from '../utils/exampleMessages';
import { parseCharacterCardFile } from '../utils/characterCardImport';

import { AVAILABLE_MODEL_IDS } from '../utils/modelConfigs';
import { getTokenTiers, normalizeTokenTierValue } from '../utils/chatConfigHelpers';
import GenerationParamSlider from '../components/GenerationParamSlider';
import {
  clampGenerationParam,
  clampGenerationParamsToModel,
  defaultGenerationParams,
  formatParamValue,
  getGenerationParamSpec,
  hasGenerationParamOverride,
  isGenerationParamSet,
  supportsGenerationParam,
} from '../utils/generationParams';
import ModelSelect from '../components/ModelSelect';
import BanNotice from '../components/BanNotice';
import { WALLPAPER_OPTIONS } from '../utils/chatPageConstants';
import { resolveBackgroundPresetId } from '../utils/backgroundPresets';
import characterDefault1 from '../assets/images/character_default_1.png';
import characterDefault2 from '../assets/images/character_default_2.png';
import characterDefault3 from '../assets/images/character_default_3.png';
import characterDefault4 from '../assets/images/character_default_4.png';
import characterDefault5 from '../assets/images/character_default_5.png';
import characterDefault6 from '../assets/images/character_default_6.png';
import characterDefault7 from '../assets/images/character_default_7.png';
import characterDefault8 from '../assets/images/character_default_8.png';
import characterDefault9 from '../assets/images/character_default_9.png';

const DEFAULT_PICTURES = [
  { name: 'character_default_1', src: characterDefault1, label: '默认图片 1' },
  { name: 'character_default_2', src: characterDefault2, label: '默认图片 2' },
  { name: 'character_default_3', src: characterDefault3, label: '默认图片 3' },
  { name: 'character_default_4', src: characterDefault4, label: '默认图片 4' },
  { name: 'character_default_5', src: characterDefault5, label: '默认图片 5' },
  { name: 'character_default_6', src: characterDefault6, label: '默认图片 6' },
  { name: 'character_default_7', src: characterDefault7, label: '默认图片 7' },
  { name: 'character_default_8', src: characterDefault8, label: '默认图片 8' },
  { name: 'character_default_9', src: characterDefault9, label: '默认图片 9' },
];

const fetchDefaultPictureFile = async (src, filename) => {
  const response = await fetch(src);
  if (!response.ok) throw new Error('Failed to load default character picture');
  const blob = await response.blob();
  return new File([blob], filename, { type: blob.type || 'image/png' });
};

// Drafts saved before the persona + long_description merge still carry the old
// shape. Fold them into the new `description` field when restoring.
const migrateDraftCharData = (charData) => {
  if (!charData) return charData;
  const normalized = { ...charData, sample: normalizeExampleMessage(charData.sample) };
  const withParams = {
    ...normalized,
    // Drafts written before generation params became optional can hold
    // out-of-range numbers; re-clamp them and keep unset ones unset so they
    // still mean "follow the model default".
    temperature: clampGenerationParam(normalized.model, 'temperature', normalized.temperature),
    top_p: clampGenerationParam(normalized.model, 'top_p', normalized.top_p),
    presence_penalty: clampGenerationParam(normalized.model, 'presence_penalty', normalized.presence_penalty),
    frequency_penalty: clampGenerationParam(normalized.model, 'frequency_penalty', normalized.frequency_penalty),
    max_tokens: isGenerationParamSet(normalized.max_tokens)
      ? normalizeTokenTierValue(normalized.model, normalized.max_tokens)
      : null,
  };
  if ('description' in charData) return withParams;
  const { persona = '', long_description: longDescription = '', ...rest } = withParams;
  const merged = [persona, longDescription].filter(Boolean).join('\n\n');
  return { ...rest, description: merged.slice(0, 15000) };
};

export default function CharacterFormPage() {
  const { t } = useTranslation();
  const normalizeModelName = (modelName) => (
    AVAILABLE_MODEL_IDS.includes(modelName)
      ? modelName
      : DEFAULT_CHAT_CONFIG.model
  );
  const toLoadedMaxTokens = (modelName, rawValue) => (
    isGenerationParamSet(rawValue)
      ? normalizeTokenTierValue(modelName, rawValue)
      : null
  );
  const InfoHint = ({ text }) => {
    const [visible, setVisible] = useState(false);
    return (
      <span
        aria-label={text}
        onMouseEnter={() => setVisible(true)}
        onMouseLeave={() => setVisible(false)}
        style={{ display: 'inline-flex', alignItems: 'center', marginLeft: 6, color: '#6b7280', cursor: 'help', position: 'relative' }}
      >
        <i className="bi bi-info-circle" style={{ fontSize: '0.9rem' }}></i>
        {visible && (
          <span style={{
            position: 'absolute',
            bottom: '130%',
            left: '50%',
            transform: 'translateX(-50%)',
            background: '#232323',
            color: '#fff',
            borderRadius: 8,
            padding: '0.35rem 0.7rem',
            fontSize: '0.82rem',
            whiteSpace: 'nowrap',
            zIndex: 9999,
            pointerEvents: 'none',
            boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
          }}>
            {text}
          </span>
        )}
      </span>
    );
  };
  const DEFAULT_CHAT_CONFIG = {
    model: 'deepseek-v4-flash',
    // `null` = "use the model's own default": the parameter is left out of the
    // request so the provider applies whatever that model ships with.
    temperature: null,
    top_p: null,
    max_tokens: null,
    presence_penalty: null,
    frequency_penalty: null,
    interface_preference: 'bubbles',
    // Prompt-only local-time marker. On by default; Pro users can turn it off.
    time_awareness: true,
  };
  const MAX_NAME_LENGTH = 50;
  const MAX_DESCRIPTION_LENGTH = 15000;
  // A character is flagged as "advanced" (长设定 badge + higher credit cost)
  // once its 角色设定 grows past this length. Must stay in sync with
  // ADVANCED_DESCRIPTION_THRESHOLD in backend/routes/character.py
  const ADVANCED_DESCRIPTION_THRESHOLD = 1500;
  const MAX_TAGLINE_LENGTH = 255;

  // Get id param from route
  const params = useParams();
  const id = params.id;
  const location = useLocation();
  const isForkMode = location.pathname.includes('/fork/');
  const mode = id ? (isForkMode ? 'fork' : 'edit') : 'create';
  const [isAppealMode, setIsAppealMode] = useState(false);
  const [hasPendingAppeal, setHasPendingAppeal] = useState(false);
  const MAX_GREETING_LENGTH = 3000;
  // Hard cap on the number of greetings (the AI-generated greeting occupies
  // one slot of this limit). Must stay in sync with MAX_GREETINGS_COUNT in
  // backend/utils/validators.py
  const MAX_GREETINGS = 20;
  const MAX_SAMPLE_LENGTH = EXAMPLE_MESSAGE_MAX_LENGTH;
  const MAX_APPEAL_REASON_LENGTH = 1000;
  const MAX_TAGS = 20;
  // Special prompt stored when a character uses an improvising greeting
  const SPECIAL_IMPROVISING_GREETING = '[IMPROVISE_GREETING]';

  const { sessionToken, userData, refreshUserData } = useContext(AuthContext);

  // A draft is only worth keeping once it holds something the user would
  // actually lose. A form still at its defaults (or made empty again) must
  // not create one, otherwise the banner offers to restore nothing.
  const hasDraftContent = useCallback((data, improvising) => {
    if (!data) return false;
    return Boolean(
      data.name?.trim()
      || data.description?.trim()
      || data.tagline?.trim()
      || data.sample?.trim()
      || (Array.isArray(data.tags) && data.tags.length > 0)
      || (Array.isArray(data.greetings) && data.greetings.some(g => g && g.trim()))
      || improvising
    );
  }, []);

  // ── Draft helpers ──────────────────────────────────────────────
  const getDraftKey = useCallback(() => {
    const uid = userData?.id || 'anonymous';
    if (mode === 'edit' && id) return `cf_draft_edit_${id}_${uid}`;
    if (mode === 'fork' && id) return `cf_draft_fork_${id}_${uid}`;
    return `cf_draft_create_${uid}`;
  }, [userData?.id, mode, id]);

  const saveDraft = useCallback((data) => {
    try {
      const serializable = {
        charData: data.charData,
        isImprovisingGreeting: data.isImprovisingGreeting,
        mode,
        id: id || null,
        savedAt: Date.now(),
      };
      localStorage.setItem(getDraftKey(), JSON.stringify(serializable));
    } catch (_) { /* quota exceeded */ }
  }, [getDraftKey, mode, id]);

  const clearDraft = useCallback(() => {
    try { localStorage.removeItem(getDraftKey()); } catch (_) {}
  }, [getDraftKey]);

  const loadDraft = useCallback(() => {
    try {
      const raw = localStorage.getItem(getDraftKey());
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      // Ignore drafts older than 7 days
      if (Date.now() - parsed.savedAt > 7 * 24 * 60 * 60 * 1000) {
        localStorage.removeItem(getDraftKey());
        return null;
      }
      parsed.charData = migrateDraftCharData(parsed.charData);
      return parsed;
    } catch (_) { return null; }
  }, [getDraftKey]);

  const navigate = useNavigate();
  const toast = useToast();
  const [charData, setCharData] = useState({
    name: '',
    description: '',
    sample: normalizeExampleMessage(''),
    tagline: '',
    tags: [],
    greetings: [],
    is_public: true,
    is_forkable: false,
    forked_from_id: null,
    forked_from_name: null,
    forked_from_creator_id: null,
    forked_from_creator_name: null,
    forked_from_creator_profile_pic: null,
    model: DEFAULT_CHAT_CONFIG.model,
    temperature: DEFAULT_CHAT_CONFIG.temperature,
    top_p: DEFAULT_CHAT_CONFIG.top_p,
    max_tokens: DEFAULT_CHAT_CONFIG.max_tokens,
    presence_penalty: DEFAULT_CHAT_CONFIG.presence_penalty,
    frequency_penalty: DEFAULT_CHAT_CONFIG.frequency_penalty,
    interface_preference: DEFAULT_CHAT_CONFIG.interface_preference,
    time_awareness: DEFAULT_CHAT_CONFIG.time_awareness,
    background: JSON.stringify({ type: 'preset', preset_id: 'none' }),
  });
  const [picture, setPicture] = useState(null);
  const [picturePreview, setPicturePreview] = useState(null);
  const [pictureAspectRatio, setPictureAspectRatio] = useState(1);
  const [avatarPicture, setAvatarPicture] = useState(null);
  const [avatarPreview, setAvatarPreview] = useState(null);
  const cardImportInputRef = useRef(null);
  const [isImportingCard, setIsImportingCard] = useState(false);
  const [cardImportNotice, setCardImportNotice] = useState('');
  const [selectedDefaultPicture, setSelectedDefaultPicture] = useState(null);
  const defaultPictureRequestRef = useRef(0);
  const [backgroundPicture, setBackgroundPicture] = useState(null);
  const [backgroundPreview, setBackgroundPreview] = useState(null);
  const [showImageGen, setShowImageGen] = useState(false);
  const handleSelectDefaultPicture = useCallback(async (src, filename) => {
    const requestId = ++defaultPictureRequestRef.current;
    setSelectedDefaultPicture(src);
    try {
      const file = await fetchDefaultPictureFile(src, filename);
      if (requestId !== defaultPictureRequestRef.current) return;
      setPicture(file);
      setAvatarPicture(file);
      setPicturePreview(src);
      setAvatarPreview(src);
      setPictureAspectRatio(1);
      setSelectedDefaultPicture(src);
      setRawSelectedFile(null);
      setShowCrop(false);
    } catch (err) {
      if (requestId === defaultPictureRequestRef.current) {
        setSelectedDefaultPicture(null);
        toast.show('加载默认图片失败', { type: 'error' });
      }
    }
  }, [toast]);
  const [isImprovisingGreeting, setIsImprovisingGreeting] = useState(false);
  const greetingRefs = useRef(new Map());
  const autoResizeTextarea = (el) => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  };
  // Auto-resize all greeting textareas when greetings array changes
  useEffect(() => {
    greetingRefs.current.forEach((el) => autoResizeTextarea(el));
  }, [charData.greetings]);
  const [showCrop, setShowCrop] = useState(false);
  const [rawSelectedFile, setRawSelectedFile] = useState(null);
  // Seed the AI image prompt from whatever the creator has filled in so far.
  const buildImagePrompt = () => {
    const parts = [charData.name.trim(), charData.tagline.trim()].filter(Boolean);
    const description = charData.description.trim();
    if (description) parts.push(description.slice(0, 120));
    const subject = parts.join('，');
    return subject
      ? `角色立绘，${subject}。半身构图，精致细节，柔和光线，高清质感。`
      : '角色立绘，半身构图，精致细节，柔和光线，高清质感。';
  };
  const [loading, setLoading] = useState(mode === 'edit' || mode === 'fork');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [appealReason, setAppealReason] = useState('');
  const [showAdvancedOptions, setShowAdvancedOptions] = useState(false);
  const draftTimerRef = useRef(null);
  const draftRestoredRef = useRef(false);
  const [showDraftBanner, setShowDraftBanner] = useState(false);
  const selectedTokenTiers = getTokenTiers(charData.model || DEFAULT_CHAT_CONFIG.model);
  // Sliders for parameters the model ignores are hidden (see
  // supportsGenerationParam), so the UI never collects a value that does nothing.
  const showTopP = supportsGenerationParam(charData.model, 'top_p');
  const showPresencePenalty = supportsGenerationParam(charData.model, 'presence_penalty');
  const showFrequencyPenalty = supportsGenerationParam(charData.model, 'frequency_penalty');
  const visiblePenaltyCount = (showPresencePenalty ? 1 : 0) + (showFrequencyPenalty ? 1 : 0);
  const hiddenParamLabels = [
    showTopP ? null : 'Top P',
    showPresencePenalty ? null : '存在惩罚',
    showFrequencyPenalty ? null : '频率惩罚',
  ].filter(Boolean).join('、');
  const isAdvancedDescription = charData.description.trim().length > ADVANCED_DESCRIPTION_THRESHOLD;

  // Greeting capacity: every manual greeting row counts as one slot and the
  // AI-generated greeting also occupies one slot in the stored greetings list,
  // so the UI cap always matches the backend limit.
  const greetingSlotsUsed = charData.greetings.length + (isImprovisingGreeting ? 1 : 0);
  const greetingSlotsLeft = Math.max(0, MAX_GREETINGS - greetingSlotsUsed);

  // ── Debounced draft auto-save ─────────────────────────────────
  useEffect(() => {
    // Don't save while still loading existing character data
    if (loading) return;
    // Don't save before draft has been restored (avoids overwriting stored draft)
    if (!draftRestoredRef.current) return;

    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(() => {
      if (hasDraftContent(charData, isImprovisingGreeting)) {
        saveDraft({ charData, isImprovisingGreeting });
      } else {
        // Everything meaningful was cleared — don't keep a stale/empty draft.
        clearDraft();
      }
    }, 800);

    return () => {
      if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    };
  }, [charData, isImprovisingGreeting, loading, mode, saveDraft, clearDraft, hasDraftContent]);

  // ── Restore draft on mount (create / edit / fork) ─────────────
  useEffect(() => {
    // For edit/fork modes, wait until server data finishes loading
    if ((mode === 'edit' || mode === 'fork') && loading) return;
    if (draftRestoredRef.current) return;
    const draft = loadDraft();
    if (draft && draft.charData && hasDraftContent(draft.charData, draft.isImprovisingGreeting)) {
      setShowDraftBanner(true);
      // Don't set draftRestoredRef.current here — wait until the user
      // actually restores or discards, so autosave can't clobber it first.
    } else {
      // Drafts written by older builds could be empty; drop them so the
      // banner never appears for content that restores nothing.
      if (draft) clearDraft();
      draftRestoredRef.current = true;
    }
  }, [mode, loadDraft, loading, clearDraft, hasDraftContent]);

  // ── beforeunload warning for unsaved changes ──────────────────
  useEffect(() => {
    const hasContent = charData.name.trim() || charData.description.trim() || charData.greetings.some(g => g.trim());
    if (!hasContent) return;

    const handler = (e) => {
      e.preventDefault();
      e.returnValue = ''; // Chrome requires this
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [charData.name, charData.description, charData.greetings]);

  // In fork mode, must be forkable
  useEffect(() => {
    if (mode !== 'fork') return;
    setCharData(prev => ({ ...prev, is_forkable: true }));
  }, [mode]);

  useEffect(() => {
    if (mode === 'edit' || mode === 'fork') {
      if (!id) {
        toast.show('缺少角色 ID', { type: 'error' });
        navigate("/");
        return;
      }
      if (!sessionToken) {
        navigate("/");
        return;
      } 
      fetch(`${window.API_BASE_URL}/api/character/${id}`, {
        headers: { 'Authorization': sessionToken }
      })
        .then(res => {
          if (!res.ok) {
            navigate("/");
            return;
          }
          return res.json();
        })
        .then(data => {
          if (!data) return;
          if (mode === 'edit' && String(data.creator_id) !== String(userData?.id)) {
            toast.show('您只能编辑自己创建的内容。', { type: 'error' });
            navigate('/profile');
            return;
          }
          // If greeting equals our special improvising marker, set the checkbox
          const loadedGreetings = Array.isArray(data.greetings) ? data.greetings : (data.greeting ? [data.greeting] : []);
          const hasImprov = loadedGreetings.includes(SPECIAL_IMPROVISING_GREETING);
          setIsImprovisingGreeting(hasImprov);
          const manualGreetings = loadedGreetings.filter(g => g !== SPECIAL_IMPROVISING_GREETING);
          
          if (mode === 'fork') {
            const loadedModel = normalizeModelName(data.model);
            // In fork mode, set forked_from fields and clear the name for new creation
            setCharData({
              name: data.name,
              description: data.description || '',
              sample: normalizeExampleMessage(data.example_messages),
              tagline: data.tagline || '',
              tags: data.tags || [],
              greetings: manualGreetings,
              is_public: !!data.is_public,
              is_forkable: true,
              forked_from_id: data.id,
              forked_from_name: data.name,
              forked_from_creator_id: data.creator_id || null,
              forked_from_creator_name: data.creator_name || null,
              forked_from_creator_profile_pic: data.creator_profile_pic || null,
              model: loadedModel,
              temperature: clampGenerationParam(loadedModel, 'temperature', data.temperature),
              top_p: clampGenerationParam(loadedModel, 'top_p', data.top_p),
              max_tokens: toLoadedMaxTokens(loadedModel, data.max_tokens),
              presence_penalty: clampGenerationParam(loadedModel, 'presence_penalty', data.presence_penalty),
              frequency_penalty: clampGenerationParam(loadedModel, 'frequency_penalty', data.frequency_penalty),
              interface_preference: data.interface_preference === 'clean' ? 'clean' : 'bubbles',
              // Defaults to on: only an explicit `false` reads as off, so a
              // character saved before this field existed stays time-aware.
              time_awareness: data.time_awareness !== false,
              background: data.background ? JSON.stringify(data.background) : JSON.stringify({ type: 'preset', preset_id: 'none' }),
            });
          } else {
            const loadedModel = normalizeModelName(data.model);
            // Edit mode
            setCharData({
              name: data.name || '',
              description: data.description || '',
              sample: normalizeExampleMessage(data.example_messages),
              tagline: data.tagline || '',
              tags: data.tags || [],
              greetings: manualGreetings,
              is_public: !!data.is_public,
              is_forkable: !!data.is_forkable,
              forked_from_id: data.forked_from_id || null,
              forked_from_name: data.forked_from_name || null,
              model: loadedModel,
              temperature: clampGenerationParam(loadedModel, 'temperature', data.temperature),
              top_p: clampGenerationParam(loadedModel, 'top_p', data.top_p),
              max_tokens: toLoadedMaxTokens(loadedModel, data.max_tokens),
              presence_penalty: clampGenerationParam(loadedModel, 'presence_penalty', data.presence_penalty),
              frequency_penalty: clampGenerationParam(loadedModel, 'frequency_penalty', data.frequency_penalty),
              interface_preference: data.interface_preference === 'clean' ? 'clean' : 'bubbles',
              time_awareness: data.time_awareness !== false,
              background: data.background ? JSON.stringify(data.background) : JSON.stringify({ type: 'preset', preset_id: 'none' }),
            });
          }
          setLoading(false);
          if (data.picture) {
            setPicturePreview(`${window.API_BASE_URL.replace(/\/$/, '')}/${String(data.picture).replace(/^\//, '')}`);
          } else {
            setPicturePreview(null);
          }
          if (data.avatar_picture) {
            setAvatarPreview(`${window.API_BASE_URL.replace(/\/$/, '')}/${String(data.avatar_picture).replace(/^\//, '')}`);
          } else if (data.picture) {
            setAvatarPreview(`${window.API_BASE_URL.replace(/\/$/, '')}/${String(data.picture).replace(/^\//, '')}`);
          } else {
            setAvatarPreview(null);
          }
          // Load background preview for uploaded backgrounds
          if (data.background && data.background.type === 'upload' && data.background.url) {
            setBackgroundPreview(`${window.API_BASE_URL.replace(/\/$/, '')}/${String(data.background.url).replace(/^\//, '')}`);
          }
          if (mode === 'edit' && data.moderation_status) {
            setIsAppealMode(true);
            fetch(`${window.API_BASE_URL}/api/content-ban-appeal/character/${id}`, {
              headers: { 'Authorization': sessionToken }
            })
              .then(res => res.ok ? res.json() : [])
              .then(appeals => {
                if (Array.isArray(appeals) && appeals.some(a => a.status === 'pending')) {
                  setHasPendingAppeal(true);
                }
              })
              .catch(() => {});
          }
        });
    }
  }, [mode, id, navigate, sessionToken, t, userData?.id]);

  const handleChange = (field, value) => {
    setCharData(prev => ({ ...prev, [field]: value }));
  };

  const handleCharacterCardImport = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setIsImportingCard(true);
    setCardImportNotice('');
    try {
      const { card, picture: importedPicture } = await parseCharacterCardFile(file);
      setCharData(prev => ({
        ...prev,
        name: card.name,
        description: card.description,
        tagline: card.tagline,
        tags: card.tags,
        greetings: card.greetings,
        sample: normalizeExampleMessage(card.sample),
        is_forkable: true,
      }));
      setIsImprovisingGreeting(false);
      if (importedPicture) {
        defaultPictureRequestRef.current += 1;
        const reader = new FileReader();
        const preview = await new Promise((resolve, reject) => {
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('无法预览导入的 PNG 图片。'));
          reader.readAsDataURL(importedPicture);
        });
        setPicture(importedPicture);
        setAvatarPicture(importedPicture);
        setPicturePreview(preview);
        setAvatarPreview(preview);
        setSelectedDefaultPicture(null);
        setRawSelectedFile(null);
        setShowCrop(false);
      }
      setCardImportNotice(card.hasCharacterBook
        ? '角色卡已导入。角色书（lorebook）未导入。'
        : '角色卡已导入，请检查内容后提交。');
      if (card.tagsWereTrimmed) {
        toast.show('角色卡标签超过 20 个，已自动保留前 20 个标签。');
      }
    } catch (error) {
      toast.show(error.message || '无法导入角色卡。', { type: 'error' });
    } finally {
      setIsImportingCard(false);
    }
  };

  const updateConfig = (key, value) => {
    handleChange(key, clampGenerationParam(charData.model, key, value));
  };

  // One button clears every sampling override at once so all parameters fall
  // back to the selected model's own defaults.
  const resetGenerationParams = () => {
    setCharData(prev => ({ ...prev, ...defaultGenerationParams() }));
  };

  const handleModelChange = (nextModel) => {
    setCharData(prev => ({
      ...prev,
      // Existing overrides are re-clamped to the new model's provider ranges
      // (e.g. temperature 2.0 is valid for DeepSeek but not DashScope).
      ...clampGenerationParamsToModel(prev, nextModel),
      model: nextModel,
      // Output length follows the new model's own default: a tier picked for the
      // previous model may exceed the new model's cap.
      max_tokens: null,
    }));
  };

  const handleSubmit = async e => {
    e.preventDefault();
    if (isSubmitting) return;
    if (!sessionToken) {
      toast.show('您需要登录才能操作。', { type: 'error' });
      navigate("/");
      return;
    }
    if (charData.name.trim().length > MAX_NAME_LENGTH) {
      toast.show(`名称超过字数限制（最多 ${MAX_NAME_LENGTH} 字）`, { type: 'error' });
      return;
    }
    if (charData.tagline.trim().length > MAX_TAGLINE_LENGTH) {
      toast.show(`简介超过字数限制（最多 ${MAX_TAGLINE_LENGTH} 字）`, { type: 'error' });
      return;
    }
    if (charData.description.trim().length > MAX_DESCRIPTION_LENGTH) {
      toast.show(`角色设定超过字数限制（最多 ${MAX_DESCRIPTION_LENGTH} 字）`, { type: 'error' });
      return;
    }
    if (greetingSlotsUsed > MAX_GREETINGS) {
      toast.show(`开场白数量超过限制（最多 ${MAX_GREETINGS} 条）`, { type: 'error' });
      return;
    }
    const oversizedGreetingIndex = charData.greetings.findIndex(greeting => greeting.trim().length > MAX_GREETING_LENGTH);
    if (oversizedGreetingIndex >= 0) {
      toast.show(`第 ${oversizedGreetingIndex + 1} 条开场白超过字数限制（最多 ${MAX_GREETING_LENGTH} 字）`, { type: 'error' });
      return;
    }
    if (charData.sample.length > MAX_SAMPLE_LENGTH) {
      toast.show(`示例对话超过字数限制（最多 ${MAX_SAMPLE_LENGTH} 字）`, { type: 'error' });
      return;
    }
    if (isAppealMode && appealReason.length > MAX_APPEAL_REASON_LENGTH) {
      toast.show(`申诉理由超过字数限制（最多 ${MAX_APPEAL_REASON_LENGTH} 字）`, { type: 'error' });
      return;
    }
    if (!charData.name.trim() || !charData.description.trim()) {
      toast.show('名称和角色设定为必填项。', { type: 'error' });
      return;
    }
    if (!charData.tags || charData.tags.length === 0) {
      toast.show('请至少添加一个标签。', { type: 'error' });
      return;
    }
    const hasAnyManualGreeting = charData.greetings.some(g => g.trim());
    if (!isImprovisingGreeting && !hasAnyManualGreeting) {
      toast.show('请至少添加一条开场白，或启用 AI 生成开场白。', { type: 'error' });
      return;
    }
    let submitPicture = picture;
    let submitAvatarPicture = avatarPicture;
    if (!submitPicture && (!picturePreview || selectedDefaultPicture)) {
      const selectedPicture = DEFAULT_PICTURES.find(item => item.src === selectedDefaultPicture);
      const defaultPicture = selectedPicture
        || DEFAULT_PICTURES[Math.floor(Math.random() * DEFAULT_PICTURES.length)];
      const requestId = ++defaultPictureRequestRef.current;
      setIsSubmitting(true);
      try {
        submitPicture = await fetchDefaultPictureFile(
          defaultPicture.src,
          `${defaultPicture.name}.png`
        );
        if (requestId !== defaultPictureRequestRef.current) {
          setIsSubmitting(false);
          toast.show('图片已更改，请再次提交。', { type: 'error' });
          return;
        }
        submitAvatarPicture = submitPicture;
        setPicture(submitPicture);
        setAvatarPicture(submitAvatarPicture);
        setPicturePreview(defaultPicture.src);
        setAvatarPreview(defaultPicture.src);
        setPictureAspectRatio(1);
        setSelectedDefaultPicture(defaultPicture.src);
      } catch (error) {
        if (requestId === defaultPictureRequestRef.current) {
          setSelectedDefaultPicture(null);
          toast.show('加载默认图片失败', { type: 'error' });
        } else {
          toast.show('图片已更改，请再次提交。', { type: 'error' });
        }
        setIsSubmitting(false);
        return;
      }
    }
    const trimmedDescription = charData.description.trim();
    const formData = new FormData();
    if (mode === 'edit') formData.append("id", id);
    // In fork mode, don't append id - create a new entity
    if (mode === 'fork') {
      formData.append("forked_from_id", charData.forked_from_id);
      formData.append("forked_from_name", charData.forked_from_name);
    }
    formData.append("name", charData.name.trim());
    formData.append("description", trimmedDescription);
    formData.append("tagline", charData.tagline.trim());
    charData.tags.forEach(tag => formData.append("tags", tag));
  // Build greetings list: manual greetings + optional improvise sentinel
  const finalGreetings = [...charData.greetings.filter(g => g.trim())];
  if (isImprovisingGreeting) {
    finalGreetings.push(SPECIAL_IMPROVISING_GREETING);
  }
  formData.append("greetings", JSON.stringify(finalGreetings));
    formData.append("sample_dialogue", charData.sample);
    const finalModel = charData.model || DEFAULT_CHAT_CONFIG.model;
    formData.append("model", finalModel);
    // "default" tells the backend to store NULL, meaning "no override: let the
    // model use its own default" instead of freezing today's numbers in.
    // Parameters the selected model ignores are omitted (not sent as "default")
    // so a value saved for another model survives a round-trip through this one.
    const appendGenerationParam = (field, value) => {
      if (!supportsGenerationParam(finalModel, field)) return;
      formData.append(field, isGenerationParamSet(value) ? String(value) : 'default');
    };
    appendGenerationParam("temperature", charData.temperature);
    appendGenerationParam("top_p", charData.top_p);
    appendGenerationParam("presence_penalty", charData.presence_penalty);
    appendGenerationParam("frequency_penalty", charData.frequency_penalty);
    appendGenerationParam(
      "max_tokens",
      isGenerationParamSet(charData.max_tokens)
        ? normalizeTokenTierValue(finalModel, charData.max_tokens)
        : null
    );
    formData.append("interface_preference", String(charData.interface_preference === 'clean' ? 'clean' : 'bubbles'));
    formData.append("time_awareness", String(charData.time_awareness !== false));
    formData.append("is_public", String(!!charData.is_public));
    formData.append("is_forkable", String(!!charData.is_forkable));
    if (submitPicture) formData.append("picture", submitPicture);
    if (submitAvatarPicture) formData.append("avatar_picture", submitAvatarPicture);
    // Background
    const bgConfig = (() => {
      try { return JSON.parse(charData.background); } catch (_) { return { type: 'none' }; }
    })();
    formData.append("background", JSON.stringify(bgConfig));
    if (bgConfig.type === 'upload' && backgroundPicture) {
      formData.append("background_picture", backgroundPicture);
    }
    setIsSubmitting(true);
    try {
      const res = await fetch(mode === 'edit' ? `${window.API_BASE_URL}/api/update-character` : `${window.API_BASE_URL}/api/create-character`, {
        method: "POST",
  headers: { 'Authorization': sessionToken },
        body: formData,
      });
      const data = await res.json();
      if (res.ok) {
        clearDraft();
        if (refreshUserData) {
          refreshUserData({ silent: true });
        }
        // If in appeal mode and no pending appeal, submit the content ban appeal after saving
        if (isAppealMode && !hasPendingAppeal) {
          try {
            await fetch(`${window.API_BASE_URL}/api/content-ban-appeal`, {
              method: 'POST',
              headers: { 'Authorization': sessionToken, 'Content-Type': 'application/json' },
              body: JSON.stringify({ entity_type: 'character', entity_id: Number(id), appeal_reason: appealReason.trim() }),
            });
          } catch (_) { /* best effort */ }
          toast.show('内容已保存并提交申诉。');
          navigate(`/character/${id}`);
        } else {
          toast.show(mode === 'edit' ? '角色已更新！' : mode === 'fork' ? '角色已完成二次创作！' : '角色已创建！');
          navigate(mode === 'edit' ? "/profile" : "/profile");
        }
      } else {
        toast.show(getApiErrorMessage(data, '发生错误。', t), { type: 'error' });
      }
    } catch (error) {
      toast.show('发生错误。', { type: 'error' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async () => {
  if (!sessionToken) {
      navigate("/");
      return;
    }
    setConfirmModal({ show: true });
  };

  const [confirmModal, setConfirmModal] = useState({ show: false });
  const [showUgcPolicyModal, setShowUgcPolicyModal] = useState(false);

  const handleDeleteConfirmed = async () => {
    setConfirmModal({ show: false });
    try {
      const res = await fetch(`${window.API_BASE_URL}/api/character/${id}/delete`, {
        method: "DELETE",
        headers: { 'Authorization': sessionToken }
      });
      const data = await res.json();
      toast.show(data.message || data.detail || '已删除角色');
      if (res.ok) navigate("/profile");
    } catch (err) {
      toast.show('发生错误。', { type: 'error' });
    }
  };

  if (loading) return null;
  return (
    <PageWrapper>
      <div className="character-form-page flex-grow-1 d-flex flex-column align-items-center" style={{ padding: '2rem 1rem', width: '100%', maxWidth: 800, margin: '0 auto' }}>
        <style>{`
          .character-form-page .form-control::placeholder,
          .character-form-page textarea::placeholder {
            color: #c5ccd3;
            opacity: 1;
          }
        `}</style>
          <h2 className="fw-bold text-dark mb-2" style={{ fontSize: '2.1rem', letterSpacing: '0.5px', textAlign: 'left', width: '100%' }}>{isAppealMode ? '修改并申诉' : mode === 'edit' ? '编辑角色' : mode === 'fork' ? '二次创作角色' : '创建角色'}</h2>
          <p className="text-muted mb-4" style={{ fontSize: '0.95rem', textAlign: 'left', width: '100%' }}>
            创建与你对话的 AI 角色，赋予它独特的性格、背景与故事。
          </p>

        {mode === 'create' && (
          <div className="w-100 mb-3">
            <input
              ref={cardImportInputRef}
              type="file"
              accept=".png,.json,image/png,application/json"
              className="d-none"
              onChange={handleCharacterCardImport}
            />
            <button
              type="button"
              className="btn btn-outline-secondary"
              disabled={isImportingCard}
              onClick={() => cardImportInputRef.current?.click()}
            >
              <i className={`bi ${isImportingCard ? 'bi-hourglass-split' : 'bi-upload'} me-2`}></i>
              {isImportingCard ? '正在导入角色卡…' : '导入角色卡'}
            </button>
            <small className="text-muted ms-2">支持 PNG 和 JSON，最大 20 MB</small>
            {cardImportNotice && (
              <div className="alert alert-info mt-3 mb-0" role="status">
                {cardImportNotice}
              </div>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="w-100" encType="multipart/form-data">
          <BanNotice banType={userData?.ban_type} banUntil={userData?.ban_until} context="upload" />

          {/* Draft restore banner */}
          {showDraftBanner && (
            <div
              className="alert d-flex align-items-center justify-content-between mb-4"
              style={{
                background: '#fef3c7',
                border: '1px solid #f59e0b',
                borderRadius: 12,
                padding: '0.75rem 1rem',
              }}
            >
              <div className="d-flex align-items-center gap-2">
                <i className="bi bi-file-earmark-text" style={{ fontSize: '1.1rem', color: '#d97706' }}></i>
                <span style={{ fontSize: '0.9rem', color: '#92400e', fontWeight: 500 }}>
                  检测到未保存的草稿，是否需要恢复？
                </span>
              </div>
              <div className="d-flex gap-2">
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{
                    background: '#f59e0b',
                    color: '#fff',
                    borderRadius: 8,
                    border: 'none',
                    fontWeight: 600,
                    padding: '0.3rem 0.8rem',
                  }}
                  onClick={() => {
                    const draft = loadDraft();
                    if (draft && draft.charData) {
                      setCharData(draft.charData);
                      if (typeof draft.isImprovisingGreeting === 'boolean') {
                        setIsImprovisingGreeting(draft.isImprovisingGreeting);
                      }
                      toast.show('草稿已恢复', { type: 'success' });
                    }
                    draftRestoredRef.current = true;
                    setShowDraftBanner(false);
                  }}
                >
                  恢复
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{
                    background: 'transparent',
                    color: '#92400e',
                    borderRadius: 8,
                    border: '1px solid #d97706',
                    fontWeight: 500,
                    padding: '0.3rem 0.8rem',
                  }}
                  onClick={() => {
                    clearDraft();
                    draftRestoredRef.current = true;
                    setShowDraftBanner(false);
                  }}
                >
                  丢弃
                </button>
              </div>
            </div>
          )}

          {isAppealMode && (
            <div className="alert alert-warning mb-4" role="alert" style={{ borderRadius: 10 }}>
              <i className="bi bi-megaphone-fill me-2"></i>
              <strong>申诉模式</strong>
              <div className="mt-1" style={{ fontSize: '0.88rem' }}>
                您可以修改内容后提交申诉。管理员将审核修改后的版本并决定是否解除限制。
              </div>
            </div>
          )}
          {/* Forked From - Display only */}
          {charData.forked_from_id && charData.forked_from_name && (
            <div
              className="mb-4 d-flex align-items-center gap-3"
              style={{
                padding: '0.75rem 1rem',
                background: 'linear-gradient(135deg, #f0f4ff 0%, #f5f0ff 100%)',
                border: '1px solid #d0d7f5',
                borderRadius: '10px',
              }}
            >
              <i className="bi bi-diagram-3-fill" style={{ fontSize: '1.1rem', color: '#7c6abf', flexShrink: 0 }}></i>
              <div className="d-flex flex-column" style={{ gap: '2px', minWidth: 0 }}>
                <span style={{ fontSize: '0.72rem', fontWeight: 600, color: '#7c6abf', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  基于此角色进行二次创作
                </span>
                <span style={{ fontSize: '0.95rem', fontWeight: 700, color: '#2d2d2d', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {charData.forked_from_name}
                </span>
                {charData.forked_from_creator_name && (
                  <button
                    type="button"
                    onClick={() => charData.forked_from_creator_id && navigate(`/profile/${encodeURIComponent(charData.forked_from_creator_id)}`)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: '5px',
                      background: 'none', border: 'none', padding: 0, cursor: charData.forked_from_creator_id ? 'pointer' : 'default',
                      color: '#555', fontSize: '0.8rem', fontWeight: 500,
                    }}
                  >
                    {charData.forked_from_creator_profile_pic ? (
                      <img
                        src={`${window.API_BASE_URL.replace(/\/$/, '')}/${String(charData.forked_from_creator_profile_pic).replace(/^\//, '')}`}
                        alt={charData.forked_from_creator_name}
                        style={{ width: 18, height: 18, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
                      />
                    ) : (
                      <i className="bi bi-person-circle" style={{ fontSize: '0.85rem' }}></i>
                    )}
                    {charData.forked_from_creator_name}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 角色图片 */}
          <FormPictureField
            id="character-picture-upload"
            label="角色图片"
            preview={picturePreview}
            aspectRatio={pictureAspectRatio}
            onAspectRatioChange={setPictureAspectRatio}
            onSelectFile={(file, dataUrl) => {
              defaultPictureRequestRef.current += 1;
              setPicture(file);
              setSelectedDefaultPicture(null);
              setPicturePreview(dataUrl);
              setRawSelectedFile(file);
              setShowCrop(true);
            }}
            avatarPreview={avatarPreview}
            showAvatar={!!picturePreview}
            presets={DEFAULT_PICTURES}
            selectedPreset={selectedDefaultPicture}
            onSelectPreset={handleSelectDefaultPicture}
            footer={
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 6 }}>
                <small className="text-muted" style={{ margin: 0 }}>
                  默认图片将同时用作封面和头像
                </small>
                <button
                  type="button"
                  onClick={() => setShowImageGen(true)}
                  disabled={isSubmitting}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    background: '#fff',
                    color: '#736B92',
                    border: '1.5px solid #736B92',
                    borderRadius: 999,
                    padding: '0.28rem 0.85rem',
                    fontSize: '0.84rem',
                    fontWeight: 600,
                    cursor: isSubmitting ? 'not-allowed' : 'pointer',
                  }}
                >
                  <i className="bi bi-stars"></i>
                  AI 生成图片
                </button>
              </div>
            }
          />

          {/* Name */}
          <FormTextField
            label="名称"
            variant="single"
            required
            value={charData.name}
            placeholder="例如：威廉·莎士比亚"
            onChange={value => handleChange('name', value)}
            maxLength={MAX_NAME_LENGTH}
          />

          {/* Tagline */}
          <FormTextField
            label="简介"
            variant="summary"
            hint="仅用于展示，不影响角色性格和对话风格"
            value={charData.tagline}
            onChange={value => handleChange('tagline', value)}
            maxLength={MAX_TAGLINE_LENGTH}
          />

          {/* 角色设定 */}
          <FormTextField
            label="角色设定"
            variant="long"
            required
            hint="设定决定了角色的行为方式和说话风格，仅自己可见"
            value={charData.description}
            placeholder="描述角色的特质、背景和说话风格。例如：文艺复兴时期的剧作家，语言华丽，喜欢用隐喻。"
            onChange={value => handleChange('description', value)}
            maxLength={MAX_DESCRIPTION_LENGTH}
          >
            <small style={{ display: 'block', color: isAdvancedDescription ? '#b45309' : '#9ca3af', marginBottom: 6, fontSize: '0.8rem', fontWeight: isAdvancedDescription ? 600 : 400 }}>
              {isAdvancedDescription
                ? <>设定超过 {ADVANCED_DESCRIPTION_THRESHOLD} 字，角色卡片封面将显示「长设定」标识，表示该角色消耗更多点数</>
                : <>设定超过 {ADVANCED_DESCRIPTION_THRESHOLD} 字后，角色卡片封面将显示「长设定」标识，表示该角色消耗更多点数</>}
            </small>
          </FormTextField>

          {/* Greetings */}
          <div className="mb-4">
            <label className="form-label fw-bold d-flex align-items-center gap-3" style={{ color: '#232323' }}>
              <span>
                开场白
                <span style={{ color: '#ef4444', marginLeft: 3 }}>*</span>
                <small style={{ marginLeft: 8, fontSize: '0.85rem', fontWeight: 400, color: greetingSlotsUsed > MAX_GREETINGS ? '#dc2626' : '#6c757d' }}>
                  {greetingSlotsUsed}/{MAX_GREETINGS} 条
                </small>
              </span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 400, whiteSpace: 'nowrap' }}>
                <input
                  id="improviseGreeting"
                  type="checkbox"
                  checked={isImprovisingGreeting}
                  disabled={!isImprovisingGreeting && charData.greetings.length >= MAX_GREETINGS}
                  title={!isImprovisingGreeting && charData.greetings.length >= MAX_GREETINGS ? `开场白已达上限（${MAX_GREETINGS} 条），请先删除部分开场白` : undefined}
                  onChange={e => setIsImprovisingGreeting(e.target.checked)}
                />
                <label htmlFor="improviseGreeting" style={{ margin: 0, fontSize: '0.95rem', cursor: 'pointer' }}>启用AI生成开场白</label>
              </span>
            </label>

            {/* Manual greeting entries */}
            {charData.greetings.map((g, idx) => (
              <div key={idx} className="d-flex gap-2 mb-2 align-items-start">
                <span style={{ minWidth: 24, textAlign: 'right', fontWeight: 600, color: '#6b7280', fontSize: '0.88rem', lineHeight: 2.2 }}>#{idx + 1}</span>
                <textarea
                  className="form-control"
                  rows={1}
                  ref={el => {
                    if (el) {
                      greetingRefs.current.set(idx, el);
                    } else {
                      greetingRefs.current.delete(idx);
                    }
                  }}
                  value={g}
                  onInput={e => autoResizeTextarea(e.target)}
                  onChange={e => {
                    const updated = [...charData.greetings];
                    updated[idx] = e.target.value;
                    handleChange('greetings', updated);
                  }}
                  placeholder=""
                  maxLength={MAX_GREETING_LENGTH}
                  style={{
                    ...GREETING_FIELD_STYLE,
                    resize: 'none',
                    overflow: 'hidden',
                    flex: 1,
                  }}
                />
                <button
                  type="button"
                  className="btn btn-outline-danger btn-sm"
                  onClick={() => {
                    const updated = charData.greetings.filter((_, i) => i !== idx);
                    handleChange('greetings', updated);
                  }}
                  style={{ borderRadius: 8, padding: '0.3rem 0.6rem', flexShrink: 0, marginTop: 2 }}
                  title="删除"
                >
                  <i className="bi bi-trash"></i>
                </button>
                <CharCounter
                  inline
                  value={g}
                  max={MAX_GREETING_LENGTH}
                  style={{ minWidth: 45, textAlign: 'right', lineHeight: 2.2 }}
                />
              </div>
            ))}

            {/* Add greeting button */}
            {greetingSlotsLeft > 0 ? (
              <button
                type="button"
                className="btn btn-outline-secondary btn-sm mt-1"
                onClick={() => handleChange('greetings', [...charData.greetings, ''])}
                style={{ borderRadius: 10 }}
              >
                <i className="bi bi-plus-lg me-1"></i>
                添加开场白
              </button>
            ) : (
              <div className="text-muted mt-1" style={{ fontSize: '0.85rem' }}>
                <i className="bi bi-info-circle me-1"></i>
                开场白数量已达上限（{MAX_GREETINGS} 条，含 AI 生成开场白）。
              </div>
            )}

            {/* Show placeholder when list is empty and improvise is off */}
            {charData.greetings.length === 0 && !isImprovisingGreeting && (
              <div className="text-muted mt-2" style={{ fontSize: '0.85rem', fontStyle: 'italic' }}>
                请至少添加一条开场白，或启用 AI 生成开场白。
              </div>
            )}

            {/* AI-generated entry indicator */}
            {isImprovisingGreeting && (
              <div className="mt-2 d-flex align-items-center gap-2" style={{ fontSize: '0.85rem', color: '#7c3aed' }}>
                <i className="bi bi-magic"></i>
                <span>AI 生成的开场白将作为一个随机选项，并占用 {MAX_GREETINGS} 条名额中的 1 条。</span>
              </div>
            )}
          </div>

          {/* Tags */}
          <FormTagsField
            tags={charData.tags}
            onChange={tags => handleChange('tags', tags)}
            maxTags={MAX_TAGS}
            sourceText={[charData.name, charData.tagline, charData.description, charData.sample]}
          />

          {/* Sample Dialogue */}
          <FormTextField
            label="示例对话（可选）"
            variant="long"
            hint="选填"
            value={charData.sample}
            placeholder={`{{user}}：你好，很高兴认识你。\n{{char}}：我也很高兴认识你。`}
            onChange={value => handleChange('sample', value)}
            maxLength={MAX_SAMPLE_LENGTH}
          />

          {/* Model & Context Window — available to all users */}
          <div className="mb-4">
            <label className="form-label fw-bold" style={{ color: '#232323', marginBottom: '0.75rem' }}>
              聊天配置
            </label>
            <div className="p-3" style={{ background: '#f8f9fa', borderRadius: '12px', border: '1px solid #e9ecef' }}>
              <div className="mb-3">
                <label className="form-label" style={{ fontSize: '0.9rem' }}>
                  模型
                  <InfoHint text={'选择语言模型。`deepseek-v4-pro` 更适合通用角色扮演；`deepseek-v4-flash` 回复更快。'} />
                </label>
                <ModelSelect
                  className="form-select"
                  value={charData.model || DEFAULT_CHAT_CONFIG.model}
                  onChange={handleModelChange}
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div>
                <label className="form-label" style={{ fontSize: '0.9rem' }}>
                  界面偏好
                  <InfoHint text={'选择消息展示方式。气泡模式使用消息气泡；简洁模式为类似 GPT 的纯文本排版。'} />
                </label>
                <select
                  className="form-select"
                  value={charData.interface_preference === 'clean' ? 'clean' : 'bubbles'}
                  onChange={e => handleChange('interface_preference', e.target.value)}
                  style={{ borderRadius: 12 }}
                >
                  <option value="bubbles">气泡模式</option>
                  <option value="clean">简洁模式</option>
                </select>
              </div>
            </div>
          </div>

          <hr style={{ borderTop: '2px solid #e9ecef', margin: '1.5rem 0' }} />

          {/* Advanced Options */}
          <div className="mb-4">
            <button
              type="button"
              className="w-100 d-flex align-items-center justify-content-between"
              onClick={() => setShowAdvancedOptions(prev => !prev)}
              aria-expanded={showAdvancedOptions}
              style={{
                background: '#f8f9fa',
                border: '1px solid #e9ecef',
                borderRadius: 14,
                color: '#232323',
                padding: '0.9rem 1rem',
                fontWeight: 700,
              }}
            >
              <span>高级选项</span>
              <span className="d-inline-flex align-items-center gap-2" style={{ color: '#6b7280', fontWeight: 500, fontSize: '0.92rem' }}>
                {showAdvancedOptions ? '收起' : '展开'}
                <i className={`bi ${showAdvancedOptions ? 'bi-chevron-up' : 'bi-chevron-down'}`}></i>
              </span>
            </button>
          </div>

          {showAdvancedOptions && (
            <div>
              {/* Sampling Config */}
              <div className="mb-4">
                <div className="d-flex align-items-center justify-content-between gap-3" style={{ marginBottom: '0.75rem' }}>
                  <label className="form-label fw-bold" style={{ color: '#232323', marginBottom: 0 }}>
                    采样参数
                  </label>
                  <button
                    type="button"
                    onClick={resetGenerationParams}
                    disabled={!hasGenerationParamOverride(charData)}
                    title="所有采样参数改回模型默认值（不向模型发送这些参数）"
                    style={{
                      border: 'none',
                      background: 'transparent',
                      color: hasGenerationParamOverride(charData) ? '#6b7280' : '#c4c8cf',
                      fontSize: '0.82rem',
                      padding: 0,
                      cursor: hasGenerationParamOverride(charData) ? 'pointer' : 'default',
                      textDecoration: hasGenerationParamOverride(charData) ? 'underline' : 'none',
                    }}
                  >
                    默认
                  </button>
                </div>
                <div className="p-3" style={{ background: '#f8f9fa', borderRadius: '12px', border: '1px solid #e9ecef' }}>
                  <GenerationParamSlider
                    className="mb-3"
                    label="温度"
                    labelClassName="form-label"
                    labelStyle={{ fontSize: '0.9rem' }}
                    inputClassName="form-range"
                    hint={<InfoHint text={'控制随机性。值越低越稳定可预测；值越高越有创意和变化。'} />}
                    {...getGenerationParamSpec(charData.model, 'temperature')}
                    value={charData.temperature}
                    onChange={next => updateConfig('temperature', next)}
                  />

                  {showTopP && (
                    <GenerationParamSlider
                      className="mb-3"
                      label="Top P"
                      labelClassName="form-label"
                      labelStyle={{ fontSize: '0.9rem' }}
                      inputClassName="form-range"
                      hint={<InfoHint text={'核采样范围。值越低可选词更集中、回复更收敛；值越高表达更发散多样。一般不建议与 Temperature 同时调节。'} />}
                      {...getGenerationParamSpec(charData.model, 'top_p')}
                      value={charData.top_p}
                      onChange={next => updateConfig('top_p', next)}
                    />
                  )}

                  <div className="row g-3">
                    <div className={visiblePenaltyCount === 0 ? 'col-md-12' : 'col-md-4'}>
                      <label className="form-label" style={{ fontSize: '0.9rem' }}>
                        最大输出 Token: {formatParamValue(charData.max_tokens)}
                        <InfoHint text={'单次回复的最大长度。留空则使用模型自身默认值。'} />
                      </label>
                      <select
                        className="form-select"
                        value={isGenerationParamSet(charData.max_tokens) ? charData.max_tokens : 'default'}
                        onChange={e => handleChange(
                          'max_tokens',
                          e.target.value === 'default' ? null : Number(e.target.value)
                        )}
                        style={{ borderRadius: 12 }}
                      >
                        <option value="default">跟随模型默认</option>
                        {selectedTokenTiers.map(tier => (
                          <option key={tier.value} value={tier.value}>
                            {tier.label} ({tier.value})
                          </option>
                        ))}
                      </select>
                    </div>
                    {showPresencePenalty && (
                      <div className={visiblePenaltyCount === 1 ? 'col-md-8' : 'col-md-4'}>
                        <GenerationParamSlider
                          label="存在惩罚"
                          labelClassName="form-label"
                          labelStyle={{ fontSize: '0.9rem' }}
                          inputClassName="form-range"
                          hint={<InfoHint text={'鼓励引入新内容。值越高，越不容易反复围绕同一主题。'} />}
                          {...getGenerationParamSpec(charData.model, 'presence_penalty')}
                          value={charData.presence_penalty}
                          onChange={next => updateConfig('presence_penalty', next)}
                        />
                      </div>
                    )}
                    {showFrequencyPenalty && (
                      <div className={visiblePenaltyCount === 1 ? 'col-md-8' : 'col-md-4'}>
                        <GenerationParamSlider
                          label="频率惩罚"
                          labelClassName="form-label"
                          labelStyle={{ fontSize: '0.9rem' }}
                          inputClassName="form-range"
                          hint={<InfoHint text={'抑制重复用词。值越高，越能减少词语和句式重复。'} />}
                          {...getGenerationParamSpec(charData.model, 'frequency_penalty')}
                          value={charData.frequency_penalty}
                          onChange={next => updateConfig('frequency_penalty', next)}
                        />
                      </div>
                    )}
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#6b7280', marginTop: '0.75rem' }}>
                    未设置的参数不会发送给模型，由模型自身的默认配置决定。
                    {hiddenParamLabels && ` 当前模型不支持${hiddenParamLabels}，对应选项已隐藏。`}
                  </div>
                </div>
              </div>

              {/* Time Awareness */}
              <div className="mb-4">
                <div className="p-3" style={{ background: '#f8f9fa', borderRadius: '12px', border: '1px solid #e9ecef' }}>
                  <div className="d-flex align-items-center justify-content-between gap-3">
                    <div>
                      <span style={{ fontSize: '0.9rem', fontWeight: 700, color: '#232323' }}>
                        时间感知
                      </span>
                      <div style={{ fontSize: '0.8rem', color: '#6b7280', marginTop: 2 }}>
                        让角色知道当前时间。
                      </div>
                    </div>
                    <div className="form-check form-switch mb-0" style={{ paddingLeft: 0 }}>
                      <input
                        className="form-check-input"
                        type="checkbox"
                        role="switch"
                        id="charTimeAwarenessToggle"
                        checked={charData.time_awareness !== false}
                        onChange={e => handleChange('time_awareness', e.target.checked)}
                        style={{ width: '2.5em', height: '1.4em', cursor: 'pointer' }}
                      />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Background Configuration */}
          <div className="mb-4">
            <label className="form-label fw-bold" style={{ color: '#232323', marginBottom: '0.75rem' }}>
              聊天背景
            </label>
            <div className="p-3" style={{ background: '#f8f9fa', borderRadius: '12px', border: '1px solid #e9ecef' }}>
              {/* Background type cards */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10, marginBottom: 16 }}>
                {(() => {
                  const currentType = (() => {
                    try { return JSON.parse(charData.background).type; } catch (_) { return 'none'; }
                  })();
                  const cards = [
                    { type: 'preset', icon: 'bi-images', title: '预设背景' },
                    { type: 'character_picture', icon: 'bi-person-bounding-box', title: '与角色图片相同' },
                    { type: 'upload', icon: 'bi-cloud-upload', title: '上传自定义' },
                  ];
                  return cards.map(card => {
                    const isActive = currentType === card.type;
                    return (
                      <button
                        key={card.type}
                        type="button"
                        onClick={() => {
                          if (card.type === 'preset') {
                            handleChange('background', JSON.stringify({ type: 'preset', preset_id: 'none' }));
                          } else if (card.type === 'upload') {
                            handleChange('background', JSON.stringify({ type: 'upload' }));
                          } else {
                            handleChange('background', JSON.stringify({ type: card.type }));
                          }
                          setBackgroundPicture(null);
                          setBackgroundPreview(null);
                        }}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: 6,
                          padding: '0.85rem 0.6rem',
                          borderRadius: 12,
                          border: isActive ? '2px solid #7c3aed' : '1px solid #d1d5db',
                          background: isActive ? '#f5f3ff' : '#fff',
                          cursor: 'pointer',
                          transition: 'border 0.15s, background 0.15s',
                          textAlign: 'center',
                        }}
                      >
                        <i
                          className={`bi ${card.icon}`}
                          style={{
                            fontSize: '1.5rem',
                            color: isActive ? '#7c3aed' : '#6b7280',
                            transition: 'color 0.15s',
                          }}
                        ></i>
                        <div style={{ fontWeight: 700, fontSize: '0.85rem', color: isActive ? '#7c3aed' : '#232323' }}>
                          {card.title}
                        </div>
                      </button>
                    );
                  });
                })()}
              </div>

              {/* Preset selection (shown when type is preset) */}
              {(() => {
                try { return JSON.parse(charData.background).type === 'preset'; } catch (_) { return false; }
              })() && (
                <div>
                  <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#374151', marginBottom: 10 }}>
                    选择预设背景
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 }}>
                    {WALLPAPER_OPTIONS.map(wallpaper => {
                      const presetId = (() => {
                        try { return JSON.parse(charData.background).preset_id; } catch (_) { return 'none'; }
                      })();
                      // Alias-aware so a character still on a retired preset id
                      // shows the gradient it now resolves to as selected.
                      const selected = resolveBackgroundPresetId(presetId) === resolveBackgroundPresetId(wallpaper.id);
                      return (
                        <button
                          key={wallpaper.id}
                          type="button"
                          onClick={() => handleChange('background', JSON.stringify({ type: 'preset', preset_id: wallpaper.id }))}
                          style={{
                            border: selected ? '2px solid #7c3aed' : '1px solid #e5e7eb',
                            borderRadius: 10,
                            background: '#fff',
                            padding: 6,
                            textAlign: 'center',
                            cursor: 'pointer',
                            transition: 'border 0.15s',
                          }}
                        >
                          <div
                            style={{
                              width: '100%',
                              height: 60,
                              borderRadius: 8,
                              background: wallpaper.css || 'linear-gradient(135deg,#f8fafc,#e5e7eb)',
                              border: '1px solid rgba(0,0,0,0.06)',
                              marginBottom: 6,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              color: '#9ca3af',
                              fontSize: '0.7rem',
                            }}
                          >
                            {wallpaper.id === 'none' ? '默认' : ''}
                          </div>
                          <div style={{ fontSize: '0.75rem', fontWeight: 600, color: '#111827' }}>
                            {wallpaper.label}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Upload background (shown when type is upload) */}
              {(() => {
                try { return JSON.parse(charData.background).type === 'upload'; } catch (_) { return false; }
              })() && (
                <div>
                  <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#374151', marginBottom: 10 }}>
                    上传背景图片
                  </div>
                  {backgroundPreview ? (
                    <div style={{ position: 'relative', display: 'inline-block' }}>
                      <img
                        src={backgroundPreview}
                        alt="背景预览"
                        style={{ maxWidth: 280, maxHeight: 140, borderRadius: 10, border: '1px solid #e5e7eb' }}
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setBackgroundPicture(null);
                          setBackgroundPreview(null);
                        }}
                        style={{
                          position: 'absolute',
                          top: -8,
                          right: -8,
                          width: 24,
                          height: 24,
                          borderRadius: '50%',
                          background: '#ef4444',
                          color: '#fff',
                          border: 'none',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: '0.75rem',
                          lineHeight: 1,
                        }}
                      >
                        <i className="bi bi-x"></i>
                      </button>
                    </div>
                  ) : (
                    <label
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 8,
                        padding: '1.5rem 1rem',
                        borderRadius: 12,
                        border: '2px dashed #d1d5db',
                        background: '#fff',
                        cursor: 'pointer',
                        transition: 'border 0.15s',
                      }}
                      onMouseEnter={e => { e.currentTarget.style.borderColor = '#7c3aed'; }}
                      onMouseLeave={e => { e.currentTarget.style.borderColor = '#d1d5db'; }}
                    >
                      <i className="bi bi-cloud-arrow-up" style={{ fontSize: '1.6rem', color: '#9ca3af' }}></i>
                      <span style={{ fontSize: '0.85rem', color: '#6b7280' }}>点击选择图片</span>
                      <input
                        type="file"
                        accept="image/*"
                        style={{ display: 'none' }}
                        onChange={e => {
                          const file = e.target.files?.[0];
                          if (file) {
                            setBackgroundPicture(file);
                            setBackgroundPreview(URL.createObjectURL(file));
                          }
                        }}
                      />
                    </label>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Visibility & Options */}
          <div className="mb-4">
            <label className="form-label fw-bold" style={{ color: '#232323', marginBottom: '1rem' }}>
              可见性与访问权限
            </label>
            
            {/* Public/Private Toggle */}
            <div className="mb-3 p-3" style={{ background: '#f8f9fa', borderRadius: '12px', border: '1px solid #e9ecef' }}>
              <div className="d-flex align-items-center justify-content-between">
                <div className="d-flex align-items-center gap-2">
                  <i className={`bi ${charData.is_public ? 'bi-globe2' : 'bi-lock-fill'}`} style={{ fontSize: '1.2rem', color: charData.is_public ? '#10b981' : '#6b7280' }}></i>
                  <div>
                    <div className="fw-semibold" style={{ fontSize: '0.95rem' }}>
                      {charData.is_public ? '公开' : '私密'}
                    </div>
                    <div className="text-muted" style={{ fontSize: '0.75rem' }}>
                      {charData.is_public 
                        ? '所有人可见'
                        : '仅自己可见'}
                    </div>
                  </div>
                </div>
                <div className="form-check form-switch">
                  <input
                    className="form-check-input"
                    type="checkbox"
                    role="switch"
                    checked={!!charData.is_public}
                    onChange={e => handleChange('is_public', e.target.checked)}
                    style={{ width: '3rem', height: '1.5rem', cursor: 'pointer' }}
                  />
                </div>
              </div>
            </div>

            {/* Forkable Toggle */}
            <div className="mb-3 p-3" style={{ background: '#f8f9fa', borderRadius: '12px', border: '1px solid #e9ecef' }}>
              <div className="d-flex align-items-center justify-content-between">
                <div className="d-flex align-items-center gap-2">
                  <i className="bi bi-diagram-3-fill" style={{ fontSize: '1.2rem', color: '#22c55e' }}></i>
                  <div>
                    <div className="fw-semibold" style={{ fontSize: '0.95rem' }}>
                      允许二次创作
                    </div>
                    <div className="text-muted" style={{ fontSize: '0.75rem' }}>
                      允许其他用户以此角色为基础进行二次创作，并自动标注原作者及原角色
                    </div>
                    {mode === 'fork' && (
                      <div style={{ fontSize: '0.72rem', color: '#9ca3af', marginTop: '2px' }}>
                        二创作品必须允许二次创作
                      </div>
                    )}
                  </div>
                </div>
                <div className="form-check form-switch">
                  <input
                    className="form-check-input"
                    type="checkbox"
                    role="switch"
                    checked={!!charData.is_forkable}
                    disabled={mode === 'fork'}
                    onChange={e => handleChange('is_forkable', e.target.checked)}
                    style={{ width: '3rem', height: '1.5rem', cursor: mode !== 'fork' ? 'pointer' : 'not-allowed' }}
                  />
                </div>
              </div>
            </div>
          </div>

          {mode === 'create' && (
            <p style={{ fontSize: '0.82rem', color: '#6b7280', marginBottom: '1rem' }}>
              点击创建即视为同意{' '}
              <button
                type="button"
                onClick={() => setShowUgcPolicyModal(true)}
                style={{ border: 'none', background: 'transparent', color: '#9a5b20', fontSize: '0.82rem', textDecoration: 'underline', padding: 0 }}
              >
                《版权与用户生成内容（UGC）发布须知》
              </button>
            </p>
          )}

          {/* Appeal reason — shown only in appeal mode */}
          {isAppealMode && (
            <div className="mb-4">
              {hasPendingAppeal ? (
                <div className="alert alert-info" role="alert" style={{ borderRadius: 10 }}>
                  <i className="bi bi-hourglass-split me-2"></i>
                  <strong>申诉审核中</strong>
                  <div className="mt-1" style={{ fontSize: '0.88rem' }}>
                    您已有一份申诉正在审核中。您仍可保存内容修改，但无法再次提交申诉，直到当前申诉处理完毕。
                  </div>
                </div>
              ) : (
                <>
                  <label className="form-label fw-bold" style={{ color: '#232323' }}>
                    申诉理由
                    <small style={{ marginLeft: 8, fontSize: '0.8rem', color: '#9ca3af', fontWeight: 400 }}>
                      (选填) 请说明您已如何修改内容，以及为何认为应解除限制
                    </small>
                  </label>
                  <textarea
                    className="form-control"
                    rows={4}
                    value={appealReason}
                    onChange={e => setAppealReason(e.target.value)}
                    placeholder="请描述您对内容的修改，以及申诉理由…"

                    style={{
                      background: '#fffbeb',
                      border: '1.5px solid #f59e0b',
                      borderRadius: 16,
                      fontSize: '1rem',
                      padding: '0.7rem 1.2rem',
                      resize: 'vertical',
                    }}
                  />
                  <small style={{ color: appealReason.length > MAX_APPEAL_REASON_LENGTH ? '#dc2626' : '#6c757d' }}>
                    {appealReason.length}/{MAX_APPEAL_REASON_LENGTH}
                  </small>
                </>
              )}
            </div>
          )}

          <div className="d-flex gap-3 mt-4 justify-content-end">
            <PrimaryButton type="submit" disabled={isSubmitting}>
              {isSubmitting ? (
                <>
                  <span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
                  处理中...
                </>
              ) : (
                <>
                  <i className={`bi ${isAppealMode && !hasPendingAppeal ? 'bi-megaphone' : 'bi-save'} me-2`}></i>
                  {isAppealMode && !hasPendingAppeal ? '保存并提交申诉' : mode === 'edit' ? '保存' : '创建'}
                </>
              )}
            </PrimaryButton>
            {mode === 'edit' && (
              <PrimaryButton
                type="button"
                disabled={isSubmitting}
                style={{
                  background: '#d32f2f',
                  color: '#fff'
                }}
                onMouseEnter={e => {
                  e.currentTarget.style.background = '#b71c1c';
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.background = '#d32f2f';
                }}
                onClick={handleDelete}
              >
                <i className="bi bi-trash me-2"></i>删除
              </PrimaryButton>
            )}
          </div>
        </form>
      </div>

      {isSubmitting && createPortal(
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            backdropFilter: 'blur(3px)',
            zIndex: 11000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 460,
              background: '#ffffff',
              borderRadius: 18,
              boxShadow: '0 16px 48px rgba(0,0,0,0.25)',
              padding: '1.25rem 1.2rem',
              textAlign: 'center',
            }}
          >
            <div className="spinner-border" role="status" aria-hidden="true" style={{ width: '2.2rem', height: '2.2rem', color: '#736B92' }}></div>
            <div style={{ marginTop: '0.9rem', fontWeight: 700, color: '#1f2937', fontSize: '1rem' }}>
              处理中...
            </div>
            <div style={{ marginTop: '0.45rem', color: '#4b5563', fontSize: '0.9rem', lineHeight: 1.5 }}>
              角色正在处理中，请稍候。
            </div>
          </div>
        </div>,
        document.body
      )}

      {showCrop && rawSelectedFile && createPortal(
        <ImageCropModal
          srcFile={rawSelectedFile}
          onCancel={() => { setShowCrop(false); setRawSelectedFile(null); }}
          onSave={({ file, dataUrl }) => {
            setAvatarPicture(file);
            setAvatarPreview(dataUrl);
            setShowCrop(false);
            setRawSelectedFile(null);
          }}
          size={160}
          mode="avatar"
        />, document.body)
      }

      <ImageGenerateModal
        show={showImageGen}
        onClose={() => setShowImageGen(false)}
        defaultPrompt={buildImagePrompt()}
        onGenerated={({ file, dataUrl }) => {
          defaultPictureRequestRef.current += 1;
          setPicture(file);
          setPicturePreview(dataUrl);
          setAvatarPicture(file);
          setAvatarPreview(dataUrl);
          setSelectedDefaultPicture(null);
          setRawSelectedFile(null);
          setShowCrop(false);
        }}
      />
      <ConfirmModal
        show={confirmModal.show}
        title={t('confirm.delete_character.title')}
        message={t('confirm.delete_character.message')}
        onConfirm={handleDeleteConfirmed}
        onCancel={() => setConfirmModal({ show: false })}
      />

      <UgcPolicyModal
        show={showUgcPolicyModal}
        onClose={() => setShowUgcPolicyModal(false)}
        onAgree={() => setShowUgcPolicyModal(false)}
      />
    </PageWrapper>
  );
}
