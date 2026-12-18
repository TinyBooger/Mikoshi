import React from 'react';
import ImagePreview from './ImagePreview';

/**
 * Renders markdown `![alt](src)` images in chat as expandable previews.
 * `node` is react-markdown's hast node and must not reach a DOM element.
 */
export default function MarkdownImage({ node, src, alt = '', title }) {
  if (!src) return null;
  return (
    <ImagePreview
      src={src}
      alt={alt}
      title={title || undefined}
      className="chat-markdown-image-preview"
    />
  );
}
