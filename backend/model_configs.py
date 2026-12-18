"""
Centralized model configuration registry.

All model metadata — pricing, context windows, rate limits, thinking support —
is defined here so that routes and utilities can derive allowed-model sets,
cost estimates, and capability checks from a single source.
"""

from datetime import datetime, timedelta, timezone
from typing import List, Dict, Optional

# ---------------------------------------------------------------------------
# Peak / idle billing windows (Beijing time, UTC+8)
# ---------------------------------------------------------------------------

BEIJING_TZ = timezone(timedelta(hours=8))

# Peak hours: 9:00-12:00 and 14:00-18:00 Beijing time. All other hours are idle.
_PEAK_WINDOWS = ((9, 12), (14, 18))


def is_peak_time(dt: Optional[datetime] = None) -> bool:
    """Return ``True`` when *dt* falls within the peak billing windows.

    *dt* defaults to the current time. Naive datetimes are assumed to already
    be Beijing time; aware datetimes are converted to Beijing time.
    """
    if dt is None:
        dt = datetime.now(BEIJING_TZ)
    elif dt.tzinfo is None:
        dt = dt.replace(tzinfo=BEIJING_TZ)
    else:
        dt = dt.astimezone(BEIJING_TZ)
    hour = dt.hour
    return any(start <= hour < end for start, end in _PEAK_WINDOWS)


# ---------------------------------------------------------------------------
# Providers
# ---------------------------------------------------------------------------

PROVIDER_DASHSCOPE = "dashscope"   # Aliyun Bailian, OpenAI-compatible endpoint
PROVIDER_DEEPSEEK = "deepseek"     # DeepSeek platform, OpenAI-compatible endpoint

# Reasoning is turned off for every model: this is a roleplay product, so a
# chain of thought buys nothing that the character prompt does not already carry,
# while it bills at the (several times higher) output rate, delays the first
# visible token, and competes with the reply for ``max_tokens``.
#
# The switch itself is provider-specific, which is why it lives here instead of
# in the request builder:
#   * DashScope  — ``enable_thinking`` is a non-OpenAI field, so it must ride in
#                  ``extra_body``. Qwen3.7 hybrid models default to thinking ON.
#   * DeepSeek   — a top-level ``thinking`` object; ``{"type": "disabled"}`` is
#                  required because omitting it (or omitting
#                  ``reasoning_effort`` alongside it) enables thinking.
DISABLE_THINKING_EXTRA_BODY: Dict[str, Dict[str, object]] = {
    PROVIDER_DASHSCOPE: {"enable_thinking": False},
    PROVIDER_DEEPSEEK: {"thinking": {"type": "disabled"}},
}


# ---------------------------------------------------------------------------
# Which optional generation parameters actually take effect
# ---------------------------------------------------------------------------

GENERATION_PARAM_NAMES = (
    "temperature",
    "top_p",
    "max_tokens",
    "presence_penalty",
    "frequency_penalty",
)

# Taken from each provider's own Chat Completions schema:
#   * DeepSeek  — ``presence_penalty`` / ``frequency_penalty`` are documented as
#                 deprecated: "will not take effect if you pass it to the API".
#   * DashScope — the OpenAI-compatible schema exposes ``presence_penalty`` but
#                 has no ``frequency_penalty`` field.
# A parameter outside a model's set is dropped before the request is built, and
# the UI hides the matching control instead of collecting a value that does
# nothing. The frontend mirrors this table in utils/generationParams.js.
SUPPORTED_GENERATION_PARAMS_BY_PROVIDER: Dict[str, "frozenset[str]"] = {
    PROVIDER_DASHSCOPE: frozenset(
        {"temperature", "top_p", "max_tokens", "presence_penalty"}
    ),
    PROVIDER_DEEPSEEK: frozenset({"temperature", "top_p", "max_tokens"}),
}


# ---------------------------------------------------------------------------
# Per-model pricing tier (used when cost varies by input token count)
# ---------------------------------------------------------------------------

class PricingTier:
    """A single pricing band keyed by input-token range [min_tokens, max_tokens).

    ``*_per_million`` fields are idle-time prices. Peak-time prices default to
    the idle values when the ``peak_*`` arguments are omitted.
    """
    def __init__(
        self,
        input_per_million: float,
        output_per_million: float,
        min_tokens: int = 0,
        max_tokens: Optional[int] = None,
        peak_input_per_million: Optional[float] = None,
        peak_output_per_million: Optional[float] = None,
    ):
        self.input_per_million = input_per_million
        self.output_per_million = output_per_million
        self.peak_input_per_million = (
            peak_input_per_million if peak_input_per_million is not None else input_per_million
        )
        self.peak_output_per_million = (
            peak_output_per_million if peak_output_per_million is not None else output_per_million
        )
        self.min_tokens = min_tokens
        self.max_tokens = max_tokens

    def __repr__(self):
        return (
            f"PricingTier(input={self.input_per_million}, "
            f"output={self.output_per_million}, "
            f"peak_input={self.peak_input_per_million}, "
            f"peak_output={self.peak_output_per_million}, "
            f"range=[{self.min_tokens}, {self.max_tokens}])"
        )


# ---------------------------------------------------------------------------
# Model configuration
# ---------------------------------------------------------------------------

class ModelConfig:
    """Immutable-ish descriptor for a single model."""

    def __init__(
        self,
        id: str,
        *,
        display_name: str = "",
        # Pricing
        pricing_tiers: List[PricingTier],
        cache_hit_price_per_million: Optional[float] = None,
        peak_cache_hit_price_per_million: Optional[float] = None,
        # Limits
        context_length: int,
        max_output_tokens: int,
        max_input_tokens: Optional[int] = None,
        # Capabilities
        thinking: bool = False,
        support_vision: bool = False,
        # Which optional generation params take effect. ``None`` derives the set
        # from ``provider`` (see SUPPORTED_GENERATION_PARAMS_BY_PROVIDER).
        generation_params: Optional[frozenset] = None,
        # Which platform serves this model; decides the client and the shape of
        # provider-specific request fields (see DISABLE_THINKING_EXTRA_BODY).
        provider: str = PROVIDER_DASHSCOPE,
        # Rate limits (RPM / TPM; None = not rate-limited by that dimension)
        rpm: Optional[int] = None,
        tpm: Optional[int] = None,
        max_concurrent: Optional[int] = None,
        # Cost multiplier (relative to qwen-plus-character = 1x)
        multiplier: float = 1.0,
    ):
        self.id = id
        self.display_name = display_name or id
        self.pricing_tiers = pricing_tiers
        self.cache_hit_price_per_million = cache_hit_price_per_million
        self.peak_cache_hit_price_per_million = peak_cache_hit_price_per_million
        self.context_length = context_length
        self.max_output_tokens = max_output_tokens
        self.max_input_tokens = max_input_tokens
        self.thinking = thinking
        self.support_vision = support_vision
        self.generation_params = (
            frozenset(generation_params) if generation_params is not None else None
        )
        self.provider = provider
        self.rpm = rpm
        self.tpm = tpm
        self.max_concurrent = max_concurrent
        self.multiplier = multiplier

    # -- convenience accessors -------------------------------------------------

    @property
    def input_price_per_million(self) -> float:
        """Default (first-tier) input price — useful for single-tier models."""
        return self.pricing_tiers[0].input_per_million if self.pricing_tiers else 0.0

    @property
    def output_price_per_million(self) -> float:
        """Default (first-tier) output price — useful for single-tier models."""
        return self.pricing_tiers[0].output_per_million if self.pricing_tiers else 0.0

    def get_pricing_tier(self, input_tokens: int) -> PricingTier:
        """Return the pricing tier that covers *input_tokens*."""
        for tier in self.pricing_tiers:
            if input_tokens >= tier.min_tokens and (
                tier.max_tokens is None or input_tokens < tier.max_tokens
            ):
                return tier
        # Fallback to last tier
        return self.pricing_tiers[-1]

    def cache_hit_price(self, *, peak: bool = False) -> Optional[float]:
        """Return the cache-hit price for the idle/peak period (or ``None``)."""
        if self.cache_hit_price_per_million is None:
            return None
        if peak and self.peak_cache_hit_price_per_million is not None:
            return self.peak_cache_hit_price_per_million
        return self.cache_hit_price_per_million

    @property
    def supported_generation_params(self) -> "frozenset[str]":
        """Optional generation params that take effect for this model.

        Anything outside this set is dropped from the provider request: sending
        it would only pretend to tune the reply (DeepSeek ignores both
        penalties; DashScope has no ``frequency_penalty``; DeepSeek flash fixes
        ``top_p`` at 1.0 in non-thinking mode).
        """
        if self.generation_params is not None:
            return self.generation_params
        return SUPPORTED_GENERATION_PARAMS_BY_PROVIDER.get(
            self.provider, frozenset(GENERATION_PARAM_NAMES)
        )

    def disable_thinking_payload(self) -> Dict[str, object]:
        """Provider-specific request fields that turn reasoning off.

        Empty when the model has no thinking mode to switch off, so a model that
        never reasons is never sent a parameter it may reject.
        """
        if not self.thinking:
            return {}
        return dict(
            DISABLE_THINKING_EXTRA_BODY.get(
                self.provider, DISABLE_THINKING_EXTRA_BODY[PROVIDER_DASHSCOPE]
            )
        )

    def tokens_to_credits(
        self,
        input_tokens: int,
        output_tokens: int,
        *,
        cached_tokens: int = 0,
        now: Optional[datetime] = None,
    ) -> float:
        """
        Convert token usage to credits (点数).

        1 credit = ¥0.001 CNY.  Cost(¥) = (tokens / 1M) × price_per_million.
        So credits = cost_¥ × 1000 = (input × input_price + output × output_price) / 1000.

        Prices are resolved for the current billing period: peak vs idle windows
        in Beijing time (see ``is_peak_time``). When *cached_tokens* > 0 and the
        model has cache-hit pricing, those tokens are billed at the lower
        cache-hit rate while the remaining prompt tokens use the normal input price.

        Returns 0.0 when pricing data is unavailable.
        """
        if not self.pricing_tiers:
            return 0.0

        peak = is_peak_time(now)
        tier = self.get_pricing_tier(input_tokens)
        input_price = tier.peak_input_per_million if peak else tier.input_per_million
        output_price = tier.peak_output_per_million if peak else tier.output_per_million
        cache_hit_price = self.cache_hit_price(peak=peak)

        if cached_tokens > 0 and cache_hit_price is not None:
            cached_input = min(cached_tokens, input_tokens)
            uncached_input = input_tokens - cached_input
            credit_input = (
                (cached_input / 1_000_000) * cache_hit_price
                + (uncached_input / 1_000_000) * input_price
            )
        else:
            credit_input = (input_tokens / 1_000_000) * input_price

        credit_output = (output_tokens / 1_000_000) * output_price
        # 1 credit = ¥0.001 → multiply cost by 1000
        return round((credit_input + credit_output) * 1000, 4)

    def __repr__(self):
        return f"ModelConfig(id={self.id!r})"


# ===========================================================================
# Registry
# ===========================================================================

MODELS: List[ModelConfig] = [
    # ------------------------------------------------------------------
    # DeepSeek
    # ------------------------------------------------------------------
    ModelConfig(
        id="deepseek-v4-flash",
        display_name="DeepSeek V4 Flash",
        pricing_tiers=[
            PricingTier(
                input_per_million=1.5,
                output_per_million=4.5,
                peak_input_per_million=3.0,
                peak_output_per_million=9.0,
            ),
        ],
        cache_hit_price_per_million=0.05,
        peak_cache_hit_price_per_million=0.10,
        context_length=1_000_000,
        max_output_tokens=384_000,
        thinking=True,
        provider=PROVIDER_DEEPSEEK,
        # DeepSeek fixes top_p at 1.0 in non-thinking mode and ignores whatever
        # is passed; this app always disables thinking, so top_p is inert here.
        # deepseek-v4-pro honours it in non-thinking mode and keeps the default
        # provider set.
        generation_params=frozenset({"temperature", "max_tokens"}),
        support_vision=True,
        max_concurrent=2500,
        multiplier=1.9,
    ),
    ModelConfig(
        id="deepseek-v4-pro",
        display_name="DeepSeek V4 Pro",
        pricing_tiers=[
            PricingTier(
                input_per_million=4.5,
                output_per_million=13.5,
                peak_input_per_million=9.0,
                peak_output_per_million=27.0,
            ),
        ],
        cache_hit_price_per_million=0.15,
        peak_cache_hit_price_per_million=0.30,
        context_length=1_000_000,
        max_output_tokens=384_000,
        thinking=True,
        provider=PROVIDER_DEEPSEEK,
        max_concurrent=500,
        multiplier=5.6,
    ),

    # ------------------------------------------------------------------
    # Qwen
    # ------------------------------------------------------------------
    ModelConfig(
        id="qwen3.7-plus",
        display_name="Qwen 3.7 Plus",
        pricing_tiers=[
            PricingTier(input_per_million=2.0, output_per_million=8.0),
        ],
        cache_hit_price_per_million=0.4,
        context_length=1_000_000,
        max_output_tokens=64_000,
        max_input_tokens=1_000_000,
        thinking=True,
        support_vision=True,
        rpm=30_000,
        tpm=10_000_000,
        multiplier=2.5,
    ),
    ModelConfig(
        id="qwen3.7-flash",
        display_name="Qwen 3.7 Flash",
        pricing_tiers=[
            PricingTier(input_per_million=0.2, output_per_million=0.8),
        ],
        cache_hit_price_per_million=0.04,
        context_length=1_000_000,
        max_output_tokens=128_000,
        max_input_tokens=32_000,
        thinking=True,
        support_vision=True,
        rpm=30_000,
        tpm=5_000_000,
        multiplier=0.25,
    ),
    ModelConfig(
        id="qwen-plus-character",
        display_name="Qwen Plus Character",
        pricing_tiers=[
            PricingTier(
                input_per_million=0.8,
                output_per_million=2.0,
                max_tokens=32_000,
            ),
        ],
        cache_hit_price_per_million=0.16,
        context_length=32_000,
        max_output_tokens=4_000,
        max_input_tokens=32_000,
        thinking=False,
        rpm=120,
        tpm=500_000,
        multiplier=1.0,
    ),
]

# -- derived lookups ----------------------------------------------------------

_MODEL_BY_ID: Dict[str, ModelConfig] = {m.id: m for m in MODELS}

ALLOWED_MODEL_IDS: set[str] = set(_MODEL_BY_ID.keys())


def get_model(model_id: str) -> Optional[ModelConfig]:
    """Look up a ModelConfig by its id string.  Returns ``None`` when unknown."""
    return _MODEL_BY_ID.get(model_id)


# Output room reserved by the per-turn context budget when the caller leaves
# ``max_tokens`` unset — the request then carries no length limit at all and the
# provider applies its own. Matches the historical hardcoded default so the
# budget of an unset request is unchanged.
DEFAULT_MAX_TOKENS_RESERVATION = 4000


def derive_per_turn_context_budget(
    model_config: ModelConfig, *, requested_max_tokens: int
) -> Dict[str, int]:
    """Derive the real per-turn input budget for a request to *model_config*.

    The provider counts prompt + completion against the context window, so
    output room is reserved first. Models may additionally advertise a larger
    context window than their real input cap (e.g. qwen3.7-flash: 1M context
    but 32k ``max_input_tokens``) — the input budget must never be derived
    from the raw ``context_length`` alone, or the compaction trigger would sit
    past the provider's real cap and never fire.

    Returns:
        ``soft_token_limit`` — per-turn input budget the compaction trigger
            scales against: ``min(context_length - reserved output,
            max_input_tokens)``.
        ``provider_input_cap`` — the provider's hard input ceiling; the
            fail-closed guard in routes/chat.py refuses requests at/above it.
        ``clamped_max_tokens`` — ``requested_max_tokens`` clamped down to the
            model's ``max_output_tokens`` (what the route should actually send).
    """
    model_context_length = int(model_config.context_length)
    model_max_output = int(model_config.max_output_tokens)
    clamped_max_tokens = max(1, min(max(1, int(requested_max_tokens)), model_max_output))
    soft_token_limit = max(1, model_context_length - clamped_max_tokens)
    if model_config.max_input_tokens is not None:
        soft_token_limit = min(soft_token_limit, int(model_config.max_input_tokens))
    provider_input_cap = (
        int(model_config.max_input_tokens)
        if model_config.max_input_tokens is not None
        else model_context_length
    )
    return {
        "soft_token_limit": soft_token_limit,
        "provider_input_cap": provider_input_cap,
        "clamped_max_tokens": clamped_max_tokens,
    }


def is_allowed_model(model_id: str) -> bool:
    """``True`` when *model_id* is a known model in the registry."""
    return model_id in _MODEL_BY_ID


def get_allowed_model_ids() -> set[str]:
    """Return the set of all known model ids (convenience for validation)."""
    return ALLOWED_MODEL_IDS.copy()
