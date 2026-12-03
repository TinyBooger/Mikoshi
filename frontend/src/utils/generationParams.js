/**
 * Advanced generation parameters (temperature / top_p / max_tokens / penalties).
 *
 * `null` means "use the model's own default": the parameter is not sent to the
 * provider at all, so the model applies whatever default it ships with. Every
 * provider and model differs (DeepSeek uses temperature 1 / top_p 1, Qwen
 * variants use their own values), so no concrete number can stand in for
 * "default" — the only correct representation is omission.
 */

import { getModelConfig } from './modelConfigs';

export const GENERATION_PARAM_KEYS = [
  'temperature',
  'top_p',
  'max_tokens',
  'presence_penalty',
  'frequency_penalty',
];

/**
 * Which optional generation parameters actually take effect, per provider —
 * mirrors SUPPORTED_GENERATION_PARAMS_BY_PROVIDER in backend/model_configs.py.
 *
 * DeepSeek documents both penalties as deprecated ("will not take effect if you
 * pass it to the API"), and DashScope's OpenAI-compatible schema has
 * presence_penalty but no frequency_penalty. Offering a control the provider
 * ignores only pretends to tune the reply, so those sliders are hidden.
 */
const SUPPORTED_GENERATION_PARAMS_BY_PROVIDER = {
  dashscope: ['temperature', 'top_p', 'max_tokens', 'presence_penalty'],
  deepseek: ['temperature', 'top_p', 'max_tokens'],
};

/**
 * True when *key* is a generation parameter the selected model honours.
 *
 * A model's own `generationParams` list wins over the provider table, mirroring
 * ModelConfig.supported_generation_params on the backend.
 */
export const supportsGenerationParam = (modelId, key) => {
  const { provider, generationParams } = getModelConfig(modelId);
  if (generationParams) return generationParams.includes(key);
  const supported = SUPPORTED_GENERATION_PARAMS_BY_PROVIDER[provider];
  return supported ? supported.includes(key) : GENERATION_PARAM_KEYS.includes(key);
};

/**
 * Slider geometry per parameter, shared by the form page and the chat sidebar.
 *
 * Bounds come from each provider's own API reference:
 *   * DashScope — temperature [0, 2), top_p (0, 1], presence_penalty [-2, 2].
 *   * DeepSeek  — temperature [0, 2], top_p (0, 1]; both penalties are
 *                 deprecated ("will not take effect if you pass it"), so they
 *                 are never offered for this provider.
 *
 * `<input type="range">` only supports inclusive bounds, so an exclusive upper
 * endpoint is stepped down to the largest reachable value (2 → 1.9 with a 0.1
 * step) and an exclusive lower endpoint is stepped up (0 → 0.05 with a 0.05
 * step). Clamping uses the same inclusive bounds, keeping stored values legal.
 */
const GENERATION_PARAM_SPECS_BY_PROVIDER = {
  dashscope: {
    temperature: { min: 0, max: 1.9, step: 0.1 },
    top_p: { min: 0.05, max: 1, step: 0.05 },
    presence_penalty: { min: -2, max: 2, step: 0.1 },
    frequency_penalty: { min: -2, max: 2, step: 0.1 },
  },
  deepseek: {
    temperature: { min: 0, max: 2, step: 0.1 },
    top_p: { min: 0.05, max: 1, step: 0.05 },
    presence_penalty: { min: -2, max: 2, step: 0.1 },
    frequency_penalty: { min: -2, max: 2, step: 0.1 },
  },
};

/**
 * Slider geometry for *key* on the model's provider. Unknown models fall back
 * to the DashScope table (see `getModelConfig`).
 */
export const getGenerationParamSpec = (modelId, key) => {
  const { provider } = getModelConfig(modelId);
  const specs = GENERATION_PARAM_SPECS_BY_PROVIDER[provider]
    || GENERATION_PARAM_SPECS_BY_PROVIDER.dashscope;
  return specs[key];
};

/** True when the user picked an explicit value instead of "model default". */
export const isGenerationParamSet = (value) =>
  value !== null && value !== undefined && value !== '';

/** True when at least one parameter overrides the model's own default. */
export const hasGenerationParamOverride = (config) =>
  GENERATION_PARAM_KEYS.some((key) => isGenerationParamSet(config?.[key]));

/** All five parameters reset to "follow the model default". */
export const defaultGenerationParams = () =>
  Object.fromEntries(GENERATION_PARAM_KEYS.map((key) => [key, null]));

/**
 * Clamp an incoming value to the parameter's range.
 * Anything unparseable (including `null`) collapses to `null` = model default.
 */
export const clampOptionalParam = (value, min, max) => {
  if (!isGenerationParamSet(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(max, Math.max(min, parsed));
};

/** Integer variant used for `max_tokens`. */
export const clampOptionalInteger = (value, min, max) => {
  if (!isGenerationParamSet(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
};

/** Clamp *value* to the parameter's provider-specific range. */
export const clampGenerationParam = (modelId, key, value) => {
  const spec = getGenerationParamSpec(modelId, key);
  return spec ? clampOptionalParam(value, spec.min, spec.max) : value;
};

/**
 * Re-clamp every generation parameter to *modelId*'s ranges (used when the user
 * switches model, e.g. a DeepSeek-only temperature of 2.0 is out of range for
 * DashScope's [0, 2)).
 */
export const clampGenerationParamsToModel = (config, modelId) =>
  Object.fromEntries(
    GENERATION_PARAM_KEYS
      .filter((key) => getGenerationParamSpec(modelId, key))
      .map((key) => [key, clampGenerationParam(modelId, key, config?.[key])]),
  );

/**
 * Neutral thumb position used while a slider follows the model default. It is
 * the middle of the range, i.e. a "not configured" placeholder — never a claim
 * about what the model's own default is.
 */
export const defaultSliderPosition = (min, max) => {
  const midpoint = min + (max - min) / 2;
  return Math.round(midpoint * 100) / 100;
};

/** Human-readable value shown next to a parameter label. */
export const formatParamValue = (value) =>
  isGenerationParamSet(value) ? String(value) : '跟随模型默认';
