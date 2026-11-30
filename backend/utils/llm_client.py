import logging
import os

import anyio
from openai import AsyncOpenAI

from model_configs import PROVIDER_DEEPSEEK, get_model

logger = logging.getLogger(__name__)

# Hard ceiling (seconds) on every socket operation against the model
# providers. The SDK raises openai.APITimeoutError if a request stalls past
# this instead of letting the caller block forever. Applied once, at client
# construction, so both providers inherit it.
CLIENT_TIMEOUT_SECONDS = 90.0


def _build_client(api_key, base_url):
    return AsyncOpenAI(api_key=api_key, base_url=base_url, timeout=CLIENT_TIMEOUT_SECONDS)


# DeepSeek client
DEEPSEEK_API_KEY = os.getenv("DEEPSEEK_API_KEY")
DEEPSEEK_BASE_URL = os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com")

# Aliyun Bailian / DashScope compatible client for Qwen models
QWEN_API_KEY = os.getenv("QWEN_API_KEY")
QWEN_BASE_URL = os.getenv("QWEN_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1")

client = _build_client(DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL)
qwen_client = _build_client(QWEN_API_KEY, QWEN_BASE_URL)

DEEPSEEK_DIRECT_MODELS = {"deepseek-v4-pro", "deepseek-v4-flash"}


def _is_deepseek_model(model):
    """``True`` when *model* is served by the DeepSeek platform.

    The registry is authoritative; the fallback set only covers ids that are not
    registered (it keeps an unknown model pinned to the provider it used to hit).
    """
    config = get_model(model) if isinstance(model, str) else None
    if config is not None:
        return config.provider == PROVIDER_DEEPSEEK
    return isinstance(model, str) and model in DEEPSEEK_DIRECT_MODELS


def _get_client_for_model(model):
    if _is_deepseek_model(model):
        return client
    return qwen_client


def _thinking_off_extra_body(model):
    """Provider-shaped fields that disable reasoning (see model_configs).

    Falling back to the DashScope shape keeps an unregistered model from
    silently reverting to provider-default thinking.
    """
    config = get_model(model) if isinstance(model, str) else None
    if config is not None:
        return config.disable_thinking_payload() or None
    if _is_deepseek_model(model):
        return {"thinking": {"type": "disabled"}}
    return {"enable_thinking": False}


_LOGGED_THINKING_POLICY = set()

_LOGGED_UNSUPPORTED_PARAMS = set()


def _log_thinking_policy_once(model, extra_body):
    """Record the reasoning switch actually sent, once per model per process."""
    if model in _LOGGED_THINKING_POLICY:
        return
    _LOGGED_THINKING_POLICY.add(model)
    logger.info(
        "🧠 Reasoning disabled | model=%s | provider_fields=%s",
        model,
        extra_body or "none (model has no thinking mode)",
    )


def _log_unsupported_params_once(model, dropped):
    """Record parameters the model ignores, once per model per process."""
    if not dropped or model in _LOGGED_UNSUPPORTED_PARAMS:
        return
    _LOGGED_UNSUPPORTED_PARAMS.add(model)
    logger.info(
        "🚫 Dropping parameters the model does not support | model=%s | params=%s",
        model,
        ", ".join(sorted(dropped)),
    )


async def stream_chat_completion_with_config(
    messages,
    model="deepseek-v4-flash",
    max_tokens=None,
    temperature=None,
    top_p=None,
    presence_penalty=None,
    frequency_penalty=None,
):
    """Stream a completion, sending only the generation parameters that are set.

    A ``None`` parameter is left out of the request entirely so the provider
    falls back to that model's own default — sending ``None`` would be
    serialized (and rejected) instead. Parameters the selected model does not
    support are dropped for the same reason: it would only look like tuning.
    """
    selected_client = _get_client_for_model(model)
    extra_body = _thinking_off_extra_body(model)
    _log_thinking_policy_once(model, extra_body)
    generation_params = {
        "max_tokens": max_tokens,
        "temperature": temperature,
        "top_p": top_p,
        "presence_penalty": presence_penalty,
        "frequency_penalty": frequency_penalty,
    }
    model_config = get_model(model) if isinstance(model, str) else None
    requested = {key for key, value in generation_params.items() if value is not None}
    if model_config is not None:
        supported = model_config.supported_generation_params
        _log_unsupported_params_once(model, requested - supported)
        requested &= supported
    stream = await selected_client.chat.completions.create(
        model=model,
        messages=messages,
        stream=True,
        stream_options={"include_usage": True},
        extra_body=extra_body,
        **{key: generation_params[key] for key in generation_params if key in requested},
    )

    try:
        async for chunk in stream:
            chunk_usage = getattr(chunk, "usage", None)
            if chunk_usage is not None:
                yield {"type": "usage", "usage": chunk_usage}

            choices = getattr(chunk, "choices", None) or []
            if not choices:
                continue

            content = getattr(choices[0].delta, "content", None)
            if content is not None:
                yield {"type": "delta", "content": content}
    finally:
        # Close the provider stream whether iteration finished, raised, or this
        # generator was closed/cancelled mid-stream (client disconnect), so the
        # provider stops generating a reply nobody will receive.
        #
        # Starlette cancels the response through an anyio cancel scope, and
        # anyio cancellation is level-triggered: a bare await here raises
        # CancelledError again immediately and abandons the close. The shielded
        # scope is the one thing that must still complete.
        with anyio.CancelScope(shield=True):
            try:
                await stream.close()
            except Exception:
                logger.debug("Provider stream close failed", exc_info=True)
