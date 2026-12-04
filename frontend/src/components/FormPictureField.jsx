import React, { useState } from 'react';
import FormFieldLabel from './FormFieldLabel';

const ACCEPTED_FORMATS = '支持 JPG / PNG / GIF / WebP / BMP / TIFF';

/**
 * Cover image picker with optional avatar overlay and preset images. Both forms
 * use it so the upload affordance, preview and optional avatar preview match.
 */
export default function FormPictureField({
  id,
  label,
  required = false,
  hint,
  placeholder = '点击上传封面图片',
  preview,
  aspectRatio,
  onAspectRatioChange,
  onSelectFile,
  avatarPreview,
  showAvatar = false,
  presets = [],
  selectedPreset = null,
  onSelectPreset,
  footer,
}) {
  const handleFile = e => {
    const file = e.target.files && e.target.files[0] ? e.target.files[0] : null;
    // Reset so selecting the same file again still triggers onChange.
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => onSelectFile(file, reader.result);
    reader.readAsDataURL(file);
  };
  const [isPresetPaletteOpen, setIsPresetPaletteOpen] = useState(false);

  return (
    <div className="mb-4">
      <FormFieldLabel required={required} hint={hint}>{label}</FormFieldLabel>
      <div
        style={{
          position: 'relative',
          width: '100%',
          maxWidth: 'min(360px, 100%)',
          aspectRatio: preview ? String(aspectRatio || 1) : '1 / 1',
          marginBottom: 12,
        }}
      >
        <label
          htmlFor={id}
          style={{
            position: 'absolute',
            inset: 0,
            display: 'block',
            borderRadius: 16,
            background: '#f5f6fa',
            border: '1.5px solid #e9ecef',
            overflow: 'hidden',
            cursor: 'pointer',
          }}
        >
          {preview ? (
            <img
              src={preview}
              alt="预览"
              onLoad={e => {
                const nextRatio = e.currentTarget.naturalWidth / e.currentTarget.naturalHeight;
                if (Number.isFinite(nextRatio) && nextRatio > 0) {
                  onAspectRatioChange(nextRatio);
                }
              }}
              style={{ width: '100%', height: '100%', objectFit: 'contain', background: '#eef2f7' }}
            />
          ) : (
            <div
              style={{
                width: '100%',
                height: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexDirection: 'column',
                color: '#94a3b8',
                gap: 8,
                fontSize: '0.95rem',
              }}
            >
              <i className="bi bi-image" style={{ fontSize: '1.7rem' }}></i>
              <span>{placeholder}</span>
              <span style={{ fontSize: '0.82rem' }}>{ACCEPTED_FORMATS}</span>
            </div>
          )}
          <input id={id} type="file" accept="image/*" className="d-none" onChange={handleFile} />
        </label>

        {showAvatar && (
          <div
            style={{
              position: 'absolute',
              right: 10,
              bottom: 10,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 4,
              pointerEvents: 'none',
            }}
          >
            <div
              style={{
                width: 72,
                height: 72,
                overflow: 'hidden',
                borderRadius: '50%',
                background: '#fff',
                border: '1px solid #e9ecef',
                boxShadow: '0 4px 12px rgba(15, 23, 42, 0.18)',
              }}
            >
              {avatarPreview ? (
                <img src={avatarPreview} alt="头像预览" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
              ) : (
                <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#888', fontSize: '0.75rem' }}>头像</div>
              )}
            </div>
            <span
              style={{
                fontSize: '0.72rem',
                lineHeight: 1,
                color: '#475569',
                background: 'rgba(255, 255, 255, 0.9)',
                borderRadius: 999,
                padding: '0.18rem 0.45rem',
                border: '1px solid #e2e8f0',
              }}
            >
              头像预览
            </span>
          </div>
        )}
      </div>

      {presets.length > 0 && (
        <div style={{ width: '100%', maxWidth: 360, marginBottom: 8 }}>
          <button
            type="button"
            aria-expanded={isPresetPaletteOpen}
            aria-controls={`${id}-preset-palette`}
            onClick={() => setIsPresetPaletteOpen(open => !open)}
            style={{
              display: 'flex',
              width: '100%',
              minHeight: 44,
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '0.55rem 0.75rem',
              color: '#51466f',
              background: '#fff',
              border: '1px solid #e2deeb',
              borderRadius: 10,
              fontSize: '0.9rem',
              fontWeight: 600,
              textAlign: 'left',
              cursor: 'pointer',
            }}
          >
            <span>
              <i className="bi bi-images" aria-hidden="true" style={{ marginRight: 8 }}></i>
              {selectedPreset ? '更换默认图片' : '选择默认图片'}
            </span>
            <i className={`bi bi-chevron-${isPresetPaletteOpen ? 'up' : 'down'}`} aria-hidden="true"></i>
          </button>
          {isPresetPaletteOpen && (
            <div
              id={`${id}-preset-palette`}
              role="group"
              aria-label="默认图片"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(60px, 1fr))',
                gap: 8,
                marginTop: 10,
              }}
            >
              {presets.map(pic => {
                const selected = selectedPreset === pic.src;
                return (
                  <button
                    key={pic.name}
                    type="button"
                    aria-label={pic.label}
                    aria-pressed={selected}
                    onClick={() => {
                      onSelectPreset(pic.src, `${pic.name}.png`);
                    }}
                    style={{
                      position: 'relative',
                      width: '100%',
                      aspectRatio: '1 / 1',
                      padding: 0,
                      overflow: 'hidden',
                      borderRadius: 12,
                      cursor: 'pointer',
                      border: selected ? '3px solid #7c3aed' : '2px solid #e9ecef',
                      boxShadow: selected ? '0 0 0 3px rgba(124, 58, 237, 0.25)' : 'none',
                      background: '#fff',
                      transition: 'border 0.15s, box-shadow 0.15s',
                    }}
                  >
                    <img src={pic.src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    {selected && (
                      <span
                        aria-hidden="true"
                        style={{
                          position: 'absolute',
                          top: 3,
                          right: 3,
                          width: 20,
                          height: 20,
                          borderRadius: '50%',
                          background: '#7c3aed',
                          color: '#fff',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: '0.7rem',
                          lineHeight: 1,
                          pointerEvents: 'none',
                        }}
                      >
                        ✓
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {footer}
    </div>
  );
}
