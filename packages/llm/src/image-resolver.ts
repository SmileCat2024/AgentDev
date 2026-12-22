/**
 * Image data resolver for LLM compilers.
 *
 * Resolves an {@link ImageInput} to data for the native wire formats by either:
 * - Passing through an explicit HTTP(S) `url`
 * - Reading the inline `base64` field (backward compat with old sessions)
 * - Reading from `path` on disk (preferred, avoids session bloat)
 *
 * Used by compileContextForAnthropic, OpenAILLM, and OpenAIResponsesLLM.
 * The framework does not probe or upload URLs; an explicit URL is only checked
 * for shape (http/https) and otherwise passed through untouched.
 */

import { readFileSync } from 'node:fs';
import type { ImageInput } from '@agentdevjs/core';

/**
 * Return `img.url` when it is an explicit HTTP(S) URL, otherwise `null`.
 * Other schemes (file:, data:, javascript:, relative paths) are not URLs the
 * compilers pass through — they fall back to the local sources.
 */
export function resolveExplicitImageUrl(img: ImageInput): string | null {
  const raw = typeof img.url === 'string' ? img.url.trim() : '';
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * Resolve an ImageInput to raw base64 data (no data-URI prefix).
 *
 * Priority: `base64` field → `path` file read.
 * Returns `null` if neither source yields data.
 */
export function resolveImageBase64(img: ImageInput): string | null {
  if (img.base64) return img.base64;
  if (img.path) {
    try {
      const buf = readFileSync(img.path);
      return buf.toString('base64');
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Build a data-URI string (e.g. "data:image/png;base64,...") from an ImageInput.
 * Returns `null` if no data can be resolved.
 */
export function resolveImageDataUri(img: ImageInput): string | null {
  const base64 = resolveImageBase64(img);
  if (!base64) return null;
  const mediaType = img.mediaType || 'image/png';
  return `data:${mediaType};base64,${base64}`;
}

/**
 * Resolve an ImageInput for URL-accepting native fields (OpenAI chat
 * `image_url`, Responses `input_image`). An explicit HTTP(S) URL wins over
 * local data; callers that need a legacy `source` fallback append it themselves.
 */
export function resolveImageUrl(img: ImageInput): string | null {
  return resolveExplicitImageUrl(img) || resolveImageDataUri(img);
}
