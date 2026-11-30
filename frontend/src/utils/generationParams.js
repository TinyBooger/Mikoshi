/**
 * Advanced generation parameters (temperature / top_p / max_tokens / penalties).
 *
 * `null` means "use the model's own default": the parameter is not sent to the
 * provider at all, so the model applies whatever default it ships with. Every
 * provider and model differs (DeepSeek uses temperature 1 / top_p 1, Qwen
 * variants use their own values), so no concrete number can stand in for
 * "default" — the only correct representation is omission.
 */

export const GENERATION_PARAM_KEYS = [
  'temperature',
  'top_p',
  'max_tokens',
  'presence_penalty',
  'frequency_penalty',
];

/** Slider geometry per parameter, shared by the form page and the chat sidebar. */
export const GENERATION_PARAM_SPECS = {
  temperature: { min: 0, max: 2, step: 0.1 },
  top_p: { min: 0, max: 1, step: 0.05 },
  presence_penalty: { min: -2, max: 2, step: 0.1 },
  frequency_penalty: { min: -2, max: 2, step: 0.1 },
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
