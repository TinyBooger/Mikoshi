/**
 * Frontend mirror of backend/model_configs.py.
 *
 * Only the fields needed for UI filtering are included:
 *  - maxOutputTokens   → caps the "max_tokens" reply-length picker
 *  - contextLength     → advertised context window
 *  - maxInputTokens    → mirrors backend max_input_tokens (real per-request
 *                        input cap, only set when it binds tighter than
 *                        contextLength, e.g. qwen3.7-flash). UI gauges must
 *                        budget from min(contextLength, maxInputTokens ??
 *                        contextLength) or they will lie (3% full when the
 *                        real budget is nearly exhausted).
 *  - multiplier        → cost multiplier relative to qwen-plus-character (1x)
 *  - provider          → drives which generation params are even offered
 *                        (see supportsGenerationParam in generationParams.js)
 *  - generationParams  → optional per-model override of the provider default;
 *                        only needed when one model in a provider family
 *                        differs (mirrors ModelConfig.generation_params)
 *  - supportVision     → model accepts image input (mirrors support_vision)
 */

const MODEL_CONFIGS = [
  // Qwen Character
  { id: "qwen-plus-character", maxOutputTokens: 4_000,  contextLength: 32_000,    multiplier: 1.0, description: "专为角色扮演优化", provider: "dashscope" },

  // DeepSeek
  { id: "deepseek-v4-pro",    maxOutputTokens: 384_000, contextLength: 1_000_000, multiplier: 5.6, description: "推理能力强，适合复杂角色", provider: "deepseek" },
  // DeepSeek fixes top_p at 1.0 in non-thinking mode and ignores the value
  // passed; this app always disables thinking. v4-pro honours it there.
  { id: "deepseek-v4-flash",  maxOutputTokens: 384_000, contextLength: 1_000_000, multiplier: 1.9, provider: "deepseek", generationParams: ["temperature", "max_tokens"], supportVision: true },

  // Qwen
  { id: "qwen3.7-plus",        maxOutputTokens: 64_000, contextLength: 1_000_000, multiplier: 2.5, description: "表现全面", provider: "dashscope", supportVision: true },
  { id: "qwen3.7-flash",       maxOutputTokens: 128_000, contextLength: 1_000_000, maxInputTokens: 32_000, multiplier: 0.25, description: "便宜", provider: "dashscope", supportVision: true },

];

/** Fast lookup by model id. */
const MODEL_MAP = Object.fromEntries(
  MODEL_CONFIGS.map((m) => [m.id, m])
);

/**
 * Return the ModelConfig for *modelId*, or a safe default (deepseek-v4-flash).
 */
export function getModelConfig(modelId) {
  return MODEL_MAP[modelId] || MODEL_MAP["qwen-plus-character"];
}

/**
 * Return the cost multiplier for *modelId* (relative to qwen-plus-character = 1x).
 */
export function getModelMultiplier(modelId) {
  return getModelConfig(modelId).multiplier ?? 1.0;
}

/**
 * Return the short description for *modelId*, or undefined when none is set.
 */
export function getModelDescription(modelId) {
  return getModelConfig(modelId).description;
}

/**
 * The canonical list of known model ids (for select dropdowns, validation, etc.).
 */
export const AVAILABLE_MODEL_IDS = MODEL_CONFIGS.map((m) => m.id);
export const ALLOWED_MODEL_SET = new Set(AVAILABLE_MODEL_IDS);

export default MODEL_CONFIGS;
