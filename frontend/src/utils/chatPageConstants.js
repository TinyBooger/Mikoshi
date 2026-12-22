/**
 * Static constants hoisted out of ChatPage.jsx.
 *
 * Nothing in here depends on props, state, or React — it is plain data plus
 * module-scope plugin/component references. Keeping these at module scope (as
 * they already were) preserves the stable object identities that the memoized
 * MessageBubble render path relies on during streaming.
 */

import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import CodeBlock from '../components/CodeBlock';
import MarkdownLink from '../components/MarkdownLink';
import MarkdownTable from '../components/MarkdownTable';
import MarkdownImage from '../components/MarkdownImage';
import { HIGHLIGHT_ALIASES, HIGHLIGHT_LANGUAGES } from './highlightLanguages';
import { GRADIENT_BACKGROUNDS } from './backgroundPresets';

/**
 * Wallpaper choices offered in the chat sidebar and the character form.
 *
 * `kind` tells the chat surface how to paint it: `none` is plain white,
 * `gradient` paints `css`, and an entry with a `url` is treated as an image.
 * Presets carry no `url` — `getSelectedWallpaper` resolves the id back to the
 * full entry.
 */
export const WALLPAPER_OPTIONS = [
  { id: 'none', label: '默认', kind: 'none', url: null, css: null },
  ...GRADIENT_BACKGROUNDS.map((bg) => ({ ...bg, kind: 'gradient', url: null })),
];

// Markdown pipeline for message bubbles.
//
// Remark (markdown -> mdast): GFM for tables/strikethrough/task lists/footnotes,
// plus math so `$inline$` and `$$display$$` are parsed as math instead of text.
export const REMARK_PLUGINS = [remarkGfm, remarkMath];

// Rehype (hast -> hast) runs in array order, so KaTeX must come first: it
// rewrites the math `code` nodes into KaTeX spans before the highlighter scans
// for `pre > code`. Otherwise a display block would look like a code block whose
// language is `math`.
export const REHYPE_PLUGINS = [
  [
    rehypeKatex,
    {
      // rehype-katex always renders with `throwOnError` first and falls back to
      // a `<span class="katex-error">` on failure, so a malformed formula shows
      // as an inline error instead of blanking the message.
      errorColor: '#e0574d',
      // Silence KaTeX's non-standard-input warnings (unicode, etc.) that models
      // trigger constantly. Genuine parse errors still surface as above.
      strict: false,
    },
  ],
  [
    rehypeHighlight,
    {
      // Only highlight fences that declare a language: guessing on plain text
      // produces more wrong colors than useful ones. Unregistered languages
      // (```mermaid, ```output) are skipped with a vfile message by the plugin
      // itself, so they degrade to plain code blocks instead of failing.
      detect: false,
      // Replaces lowlight's `common` default (37 grammars) rather than extending
      // it — see utils/highlightLanguages.js for the set and the reasoning.
      // `subset` is not used here: it only narrows what `detect` may guess.
      languages: HIGHLIGHT_LANGUAGES,
      aliases: HIGHLIGHT_ALIASES,
    },
  ],
];

// Renderer overrides for the markdown pipeline.
//
// Kept at module scope so the object identity is stable across renders — an
// inline object literal would be a new value every render, which defeats the
// React.memo on MessageBubble during streaming.
export const MARKDOWN_COMPONENTS = {
  pre: CodeBlock,
  a: MarkdownLink,
  table: MarkdownTable,
};

// Chat-only variant: markdown images become small clickable previews that open
// a full-image lightbox. The share card keeps plain `<img>` elements because it
// is a stateless tree rasterised by html2canvas.
export const INTERACTIVE_MARKDOWN_COMPONENTS = {
  ...MARKDOWN_COMPONENTS,
  img: MarkdownImage,
};

// Ceiling is defined by the highest entry in SHARED_TOKEN_TIERS.
export const SHARED_TOKEN_LIMITS = { min: 1, defaultValue: 4096 };
export const SHARED_TOKEN_TIERS = [
  { value: 1024, label: '短句' },
  { value: 2048, label: '段落' },
  { value: 4096, label: '长回复' },
  { value: 6144, label: '超长回复' },
  { value: 8192, label: '最大' },
];

export const DEFAULT_ADVANCED_CHAT_CONFIG = {
  model: 'qwen-plus-character',
  // `null` = "use the model's own default": the parameter is left out of the
  // request entirely. Every model/provider ships a different default, so there
  // is no value we could sensibly send instead.
  temperature: null,
  top_p: null,
  max_tokens: null,
  presence_penalty: null,
  frequency_penalty: null,
  interface_preference: 'bubbles',
  // Prompt-only local-time marker. On by default; Pro users can turn it off.
  time_awareness: true,
  // Persisted selection is a preset/character id; uploaded images are session-only.
  wallpaper: 'none',
};

// Sentinel used to indicate a character should have an improvising greeting
export const SPECIAL_IMPROVISING_GREETING = '[IMPROVISE_GREETING]';

export const CHAT_INPUT_MAX_HEIGHT = 200;
export const CHAT_INPUT_BASE_HEIGHT = 44;

// Right padding that keeps typed text clear of the image/voice/send buttons
// while they sit inline with a one-line field. `utils/textarea.js` measures
// against this same width, so the one-line / tool-row decision cannot oscillate.
export const CHAT_INPUT_INLINE_ACTIONS_PADDING = '8.5rem';

// Extra trailing room for the recording waveform that appears left of the voice
// button: wave slot width (8rem) + the toolbar gap (0.375rem).
export const CHAT_INPUT_INLINE_WAVE_GUTTER = '8.375rem';
