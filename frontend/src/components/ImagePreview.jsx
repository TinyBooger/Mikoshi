import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import '../styles/ImagePreview.css';

/**
 * Full-screen viewer for a chat image.
 *
 * The image is laid out at its natural size, scaled down proportionally only
 * when it would not fit in the viewport, so the original aspect ratio is kept
 * and the whole image is visible. Closing restores focus to the thumbnail that
 * opened it.
 */
function ImageLightbox({ src, alt, onClose }) {
  const { t } = useTranslation();
  const closeButtonRef = useRef(null);

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    const previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeButtonRef.current?.focus({ preventScroll: true });

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      // The close button is the only focusable control in the dialog.
      if (event.key === 'Tab') {
        event.preventDefault();
        closeButtonRef.current?.focus({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      document.body.style.overflow = previousBodyOverflow;
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [onClose]);

  return createPortal(
    <div
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t('image_preview.dialog_label')}
      onClick={(event) => {
        // The lightbox is portalled, but React still bubbles events through
        // the bubble that rendered the image (which toggles the message clock).
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="image-lightbox-stage">
        <img
          className="image-lightbox-image"
          src={src}
          alt={alt}
          draggable={false}
          onClick={(event) => event.stopPropagation()}
        />
      </div>
      <button
        ref={closeButtonRef}
        type="button"
        className="image-lightbox-close"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        aria-label={t('image_preview.close')}
        title={t('image_preview.close')}
      >
        <i className="bi bi-x-lg" aria-hidden="true" />
      </button>
    </div>,
    document.body,
  );
}

/**
 * Small clickable image preview. Clicking the thumbnail opens the full image
 * in a lightbox instead of navigating away from the chat.
 */
export default function ImagePreview({
  src,
  alt = '',
  className = '',
  imageClassName = '',
  title,
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const handleOpen = useCallback(() => setOpen(true), []);
  const handleClose = useCallback(() => setOpen(false), []);

  if (!src) return null;

  const resolvedAlt = alt || t('image_preview.default_alt');
  const triggerClassName = className ? `image-preview ${className}` : 'image-preview';
  const thumbnailClassName = imageClassName
    ? `image-preview-thumb ${imageClassName}`
    : 'image-preview-thumb';

  return (
    <>
      <button
        type="button"
        className={triggerClassName}
        onClick={handleOpen}
        aria-label={t('image_preview.view', { alt: resolvedAlt })}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={title || t('image_preview.view_hint')}
      >
        <img
          className={thumbnailClassName}
          src={src}
          alt={resolvedAlt}
          loading="lazy"
          decoding="async"
          draggable={false}
        />
      </button>
      {open && <ImageLightbox src={src} alt={resolvedAlt} onClose={handleClose} />}
    </>
  );
}
