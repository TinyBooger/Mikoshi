import React, { useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import defaultPicture from '../assets/images/default-picture.png';
import defaultAvatar from '../assets/images/default-avatar.png';
import defaultScene from '../assets/images/default-scene.svg';
import { AuthContext } from './AuthProvider';
import { useLikeToggle } from '../hooks/useInteractions';
import { getCachedImageSize, rememberImageSize } from '../lib/imageSizes';

function readImageIntrinsicSize(entity) {
  const width = Number(entity?.image_width ?? entity?.picture_width);
  const height = Number(entity?.image_height ?? entity?.picture_height);
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return { width, height };
  }
  return null;
}

export default function DiscoverMasonryCard({
  type,
  entity,
  onClick,
  disableClick = false,
  likedOverride,
  priority = false,
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { userData, sessionToken } = useContext(AuthContext);
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 640
  );
  const [isCreatorHovered, setIsCreatorHovered] = useState(false);
  const [isCardHovered, setIsCardHovered] = useState(false);
  const [isAdvancedBadgeHovered, setIsAdvancedBadgeHovered] = useState(false);
  const [isDetailCtaActive, setIsDetailCtaActive] = useState(false);
  // Public lists are cached anonymously, so "added to my personas" has to be
  // read from the overlay; a toggle made on this card wins until it changes.
  const [personaAddedOverride, setPersonaAddedOverride] = useState(null);
  const [isAddPersonaHovered, setIsAddPersonaHovered] = useState(false);
  const [isLikeHovered, setIsLikeHovered] = useState(false);
  const [cardTilt, setCardTilt] = useState({ x: 0, y: 0 });

  const likeToggle = useLikeToggle(type, sessionToken);
  // The overlay wins once it resolves; until then the card keeps whatever the
  // public response said.
  const isLiked = likedOverride !== undefined ? likedOverride : Boolean(entity?.liked);
  const likeCount = typeof entity?.likes === 'number' ? entity.likes : 0;
  const isLikeLoading = likeToggle.isPending;

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleResize = () => setIsMobile(window.innerWidth < 640);
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const {
    id,
    name,
    picture,
    creator_id,
    creator_name,
    views,
    likes,
    is_public,
    is_forkable,
  } = entity;

  let description = '';
  if (type === 'character') {
    description = entity.tagline || '';
  } else if (type === 'scene') {
    description = entity.intro || '';
  } else if (type === 'persona') {
    description = entity.intro || '';
  }

  let primaryTag = '';
  if (Array.isArray(entity?.tags) && entity.tags.length > 0) {
    const first = entity.tags[0];
    if (first && typeof first === 'object') {
      primaryTag = first.name ?? first.label ?? String(first.id ?? '');
    } else if (first != null) {
      primaryTag = String(first);
    }
  }

  const getTagAccentColor = (label) => {
    const source = String(label || 'tag');
    let hash = 0;
    for (let i = 0; i < source.length; i++) {
      hash = source.charCodeAt(i) + ((hash << 5) - hash);
      hash |= 0;
    }
    let hue = Math.abs(hash) % 360;
    if (hue >= 250 && hue <= 310) {
      hue = (hue + 90) % 360;
    }
    return `hsl(${hue}, 72%, 44%)`;
  };

  const tagAccent = getTagAccentColor(primaryTag);

  let creatorDisplay = '未知';
  if (creator_name) {
    creatorDisplay = typeof creator_name === 'object' ? creator_name.name : creator_name;
  } else if (entity.creator_name) {
    creatorDisplay = entity.creator_name || '未知';
  }

  const creatorAvatarRaw =
    entity.creator_profile_pic ||
    entity.creator_avatar ||
    entity.creator_avatar_picture ||
    (typeof creator_name === 'object'
      ? creator_name.profile_pic || creator_name.avatar || creator_name.avatar_picture
      : null);

  const creatorAvatarBase =
    typeof window !== 'undefined' && window.API_BASE_URL
      ? window.API_BASE_URL.replace(/\/$/, '')
      : '';
  const creatorAvatar = creatorAvatarRaw
    ? `${creatorAvatarBase}/${String(creatorAvatarRaw).replace(/^\//, '')}`
    : defaultAvatar;

  const clickSuppressed = disableClick;
  const fallbackPicture = type === 'persona'
    ? defaultAvatar
    : type === 'scene' ? defaultScene : defaultPicture;
  const imageUrl = picture
    ? `${creatorAvatarBase}/${String(picture).replace(/^\//, '')}`
    : fallbackPicture;
  const [measuredSize, setMeasuredSize] = useState(() => getCachedImageSize(imageUrl));
  const intrinsicSize = readImageIntrinsicSize(entity);
  const boxSize = intrinsicSize || measuredSize;
  const isAdvancedCharacter = type === 'character' && entity?.context_label === 'advanced';
  const isOwnPersona = type === 'persona' && !!(userData && String(userData.id) === String(creator_id));
  const isPersonaAdded = isOwnPersona || (personaAddedOverride ?? isLiked);

  // Drop the local override once the authoritative flag catches up with it; it
  // only has to survive while no overlay is available for this card.
  useEffect(() => {
    setPersonaAddedOverride(null);
  }, [entity?.id, isLiked]);

  const handleClick = () => {
    if (clickSuppressed) return;
    if (onClick) {
      onClick(entity);
      return;
    }
    if (type === 'character') {
      navigate(`/chat?character=${encodeURIComponent(id)}`);
    } else if (type === 'scene') {
      navigate(`/chat?scene=${encodeURIComponent(id)}`);
    } else if (type === 'persona') {
      navigate(`/persona/${encodeURIComponent(id)}`);
    }
  };

  const handleViewDetail = (e) => {
    e.stopPropagation();
    // Seed the detail page with the card we already render so it opens instantly.
    navigate(`/${type}/${id}`, { state: { preview: { ...entity, type } } });
  };

  const handleCreatorClick = (e) => {
    e.stopPropagation();
    if (!creator_id) return;
    navigate(`/profile/${encodeURIComponent(creator_id)}`);
  };

  const handleLike = (e) => {
    e.stopPropagation();
    if (!sessionToken || isLikeLoading) return;
    likeToggle.mutate({ id, nextLiked: !isLiked });
  };

  const handleAddPersona = (e) => {
    e.stopPropagation();
    if (!sessionToken || isLikeLoading || isOwnPersona) return;
    const nextAdded = !isPersonaAdded;
    setPersonaAddedOverride(nextAdded);
    likeToggle.mutate(
      { id, nextLiked: nextAdded },
      {
        onError: (error) => {
          // 400 means the server already matches the desired state.
          if (error?.status !== 400) setPersonaAddedOverride(null);
        },
      }
    );
  };

  const handleCardMouseMove = (e) => {
    if (isMobile) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - rect.left) / rect.width;
    const py = (e.clientY - rect.top) / rect.height;
    const maxTilt = 5;
    const tiltY = (px - 0.5) * maxTilt * 2;
    const tiltX = (0.5 - py) * maxTilt * 2;
    setCardTilt({ x: tiltX, y: tiltY });
  };

  return (
    <article
      style={{
        width: '100%',
        borderRadius: isMobile ? '16px' : '20px',
        border: '1px solid #e9ecef',
        background: '#f9fafb',
        boxShadow:
          isAdvancedCharacter && isCardHovered
            ? '0 0 0 1px rgba(215, 164, 59, 0.35), 0 8px 24px rgba(215, 164, 59, 0.22)'
            : '0 2px 10px rgba(0,0,0,0.08)',
        transform: isCardHovered && !isMobile
          ? `perspective(900px) rotateX(${cardTilt.x.toFixed(2)}deg) rotateY(${cardTilt.y.toFixed(2)}deg) translateY(-4px)`
          : 'perspective(900px) rotateX(0deg) rotateY(0deg) translateY(0px)',
        transformStyle: 'preserve-3d',
        willChange: 'transform, box-shadow',
        cursor: clickSuppressed ? 'default' : 'pointer',
        overflow: 'hidden',
        breakInside: 'avoid',
        transition: 'transform 0.16s ease, box-shadow 0.2s ease',
      }}
      onClick={clickSuppressed ? undefined : handleClick}
      onMouseEnter={() => !isMobile && setIsCardHovered(true)}
      onMouseMove={handleCardMouseMove}
      onMouseLeave={() => {
        setIsCardHovered(false);
        setIsAdvancedBadgeHovered(false);
        setCardTilt({ x: 0, y: 0 });
      }}
    >
      <div
        style={{
          position: 'relative',
          width: '100%',
          // When the record carries intrinsic image dimensions the box is
          // reserved before the file arrives, so the masonry never reflows.
          aspectRatio: boxSize ? `${boxSize.width} / ${boxSize.height}` : undefined,
          background: '#e9ecef',
          borderTopLeftRadius: isMobile ? '10px' : '12px',
          borderTopRightRadius: isMobile ? '10px' : '12px',
          overflow: 'hidden',
        }}
      >
        {primaryTag && (
          <span
            className="text-uppercase"
            title={primaryTag}
            style={{
              position: 'absolute',
              top: isMobile ? 6 : 8,
              left: isMobile ? 6 : 8,
              zIndex: 2,
              maxWidth: isMobile ? '62%' : '56%',
              padding: isMobile ? '0.22rem 0.48rem' : '0.24rem 0.55rem',
              borderRadius: '999px',
              fontSize: isMobile ? '0.52rem' : '0.56rem',
              fontWeight: 600,
              letterSpacing: 0.25,
              lineHeight: 1,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.3rem',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              color: '#4b416a',
              background: 'rgba(255, 255, 255, 0.9)',
              border: '1px solid rgba(255, 255, 255, 0.92)',
              boxShadow: `inset 2px 0 0 ${tagAccent}, 0 4px 12px rgba(0, 0, 0, 0.12)`,
              textShadow: 'none',
            }}
          >
            <span
              style={{
                width: isMobile ? '0.3rem' : '0.34rem',
                height: isMobile ? '0.3rem' : '0.34rem',
                borderRadius: '999px',
                background: tagAccent,
                flexShrink: 0,
              }}
            />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{primaryTag}</span>
          </span>
        )}
        <div style={{ position: 'absolute', top: isMobile ? 5 : 6, right: isMobile ? 5 : 6, display: 'flex', gap: isMobile ? 3 : 4, zIndex: 2 }}>
          {isAdvancedCharacter && (
            <div
              style={{ position: 'relative', display: 'inline-flex' }}
              onMouseEnter={() => setIsAdvancedBadgeHovered(true)}
              onMouseLeave={() => setIsAdvancedBadgeHovered(false)}
            >
              <span
                style={{
                  background: 'linear-gradient(135deg, #F8E39A 0%, #E1B755 45%, #C88A1B 100%)',
                  color: '#4A3210',
                  fontSize: isMobile ? '0.54rem' : '0.58rem',
                  padding: isMobile ? '2px 5px' : '2px 6px',
                  borderRadius: '999px',
                  fontWeight: 700,
                  lineHeight: 1,
                  border: '1px solid rgba(255, 245, 203, 0.9)',
                  letterSpacing: '0.3px',
                  boxShadow: '0 1px 5px rgba(146, 98, 19, 0.35)',
                }}
              >
                长设定
              </span>
              {isAdvancedBadgeHovered && (
                <span
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    right: 0,
                    whiteSpace: 'nowrap',
                    background: 'rgba(35, 27, 10, 0.95)',
                    color: '#F7E6B5',
                    fontSize: '0.64rem',
                    lineHeight: 1.2,
                    padding: '0.28rem 0.45rem',
                    borderRadius: '0.35rem',
                    border: '1px solid rgba(248, 227, 154, 0.4)',
                    boxShadow: '0 6px 16px rgba(0, 0, 0, 0.25)',
                    pointerEvents: 'none',
                  }}
                >
                  长设定角色，拥有更丰富的细节
                </span>
              )}
            </div>
          )}
          {is_public === false && (
            <span
              title="私密"
              style={{
                background: 'rgba(107, 114, 128, 0.9)',
                color: '#fff',
                fontSize: isMobile ? '0.5rem' : '0.55rem',
                padding: isMobile ? '2px 5px' : '2px 6px',
                borderRadius: '4px',
                fontWeight: 600,
                lineHeight: 1,
              }}
            >
              <i className="bi bi-lock-fill" style={{ fontSize: '0.5rem' }}></i>
            </span>
          )}
          {is_forkable && (
            <span
              title="允许二创"
              style={{
                background: 'rgba(34, 197, 94, 0.9)',
                color: '#fff',
                fontSize: isMobile ? '0.5rem' : '0.55rem',
                padding: isMobile ? '2px 5px' : '2px 6px',
                borderRadius: '4px',
                fontWeight: 600,
                lineHeight: 1,
              }}
            >
              <i className="bi bi-diagram-3-fill" style={{ fontSize: '0.5rem' }}></i>
            </span>
          )}
        </div>
        <img
          src={imageUrl}
          alt={name}
          width={boxSize?.width}
          height={boxSize?.height}
          loading={priority ? 'eager' : 'lazy'}
          fetchPriority={priority ? 'high' : 'auto'}
          decoding="async"
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            if (!naturalWidth || !naturalHeight) return;
            rememberImageSize(imageUrl, naturalWidth, naturalHeight);
            if (intrinsicSize) return;
            if (
              measuredSize &&
              measuredSize.width === naturalWidth &&
              measuredSize.height === naturalHeight
            ) {
              return;
            }
            setMeasuredSize({ width: naturalWidth, height: naturalHeight });
          }}
          onError={(event) => {
            event.currentTarget.onerror = null;
            event.currentTarget.src = fallbackPicture;
          }}
          style={{
            width: '100%',
            height: boxSize ? '100%' : 'auto',
            objectFit: boxSize ? 'cover' : undefined,
            display: 'block',
          }}
        />
      </div>

      <div style={{ padding: isMobile ? '0.56rem 0.58rem 0.68rem' : '0.65rem 0.7rem 0.85rem', display: 'flex', flexDirection: 'column', gap: isMobile ? '0.3rem' : '0.35rem' }}>
        <div className="d-flex align-items-start justify-content-between" style={{ gap: isMobile ? '0.4rem' : '0.5rem' }}>
          <h5
            className="fw-bold mb-0"
            style={{
              fontSize: isMobile ? '0.96rem' : '1.05rem',
              lineHeight: 1.15,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              color: '#000000',
            }}
            title={name}
          >
            {name}
            {entity.forked_from_id && (
              <span style={{
                display: 'inline-block',
                marginLeft: '5px',
                fontSize: '0.6rem',
                fontWeight: 600,
                color: '#7c6abf',
                background: 'rgba(124,106,191,0.1)',
                border: '1px solid rgba(124,106,191,0.3)',
                borderRadius: '4px',
                padding: '1px 4px',
                verticalAlign: 'middle',
                lineHeight: 1.4,
                whiteSpace: 'nowrap',
              }}>
                <i className="bi bi-diagram-3-fill" style={{ fontSize: '0.5rem', marginRight: '2px' }}></i>
                二创
              </span>
            )}
          </h5>
        </div>

        <p
          className="mb-0"
          style={{
            fontSize: isMobile ? '0.7rem' : '0.76rem',
            lineHeight: 1.18,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            display: '-webkit-box',
            WebkitLineClamp: isMobile ? 1 : 2,
            WebkitBoxOrient: 'vertical',
            color: '#a0a0a0',
          }}
        >
          {description || '暂无简介'}
        </p>

        <div className="d-flex align-items-center justify-content-between" style={{ fontSize: isMobile ? '0.63rem' : '0.68rem', color: '#6c757d', gap: isMobile ? '0.4rem' : '0.5rem', lineHeight: 1.4 }}>
          <div
            className="d-flex align-items-center"
            style={{
              gap: isMobile ? '0.3rem' : '0.35rem',
              minWidth: 0,
              cursor: creator_id ? 'pointer' : 'default',
              padding: isMobile ? '0.1rem 0.24rem' : '0.12rem 0.3rem',
              borderRadius: '999px',
              color: creator_id && isCreatorHovered ? '#5f4f8a' : '#6c757d',
              background: creator_id && isCreatorHovered ? 'rgba(115, 107, 146, 0.12)' : 'transparent',
              transition: 'background-color 0.16s ease, color 0.16s ease',
            }}
            title={creatorDisplay}
            onClick={creator_id ? handleCreatorClick : undefined}
            onMouseEnter={() => creator_id && setIsCreatorHovered(true)}
            onMouseLeave={() => setIsCreatorHovered(false)}
          >
            <img
              src={creatorAvatar}
              alt={creatorDisplay}
              loading="lazy"
              decoding="async"
              onError={(event) => {
                event.currentTarget.onerror = null;
                event.currentTarget.src = defaultAvatar;
              }}
              style={{
                width: isMobile ? '16px' : '18px',
                height: isMobile ? '16px' : '18px',
                minWidth: isMobile ? '16px' : '18px',
                minHeight: isMobile ? '16px' : '18px',
                maxWidth: isMobile ? '16px' : '18px',
                maxHeight: isMobile ? '16px' : '18px',
                aspectRatio: '1 / 1',
                display: 'block',
                borderRadius: '50%',
                objectFit: 'cover',
                flexShrink: 0,
                border: '1px solid #e5e7eb',
              }}
            />
            <span
              style={{
                fontSize: isMobile ? '0.69rem' : '0.74rem',
                lineHeight: 1.2,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                textDecoration: creator_id && isCreatorHovered ? 'underline' : 'none',
              }}
            >
              {creatorDisplay}
            </span>
          </div>

          {type === 'persona' ? (
            <button
              onClick={handleAddPersona}
              onMouseEnter={() => setIsAddPersonaHovered(true)}
              onMouseLeave={() => setIsAddPersonaHovered(false)}
              title={isPersonaAdded ? '已添加自设' : '添加到我的自设'}
              disabled={isLikeLoading || isOwnPersona}
              style={{
                width: isMobile ? '28px' : '30px',
                height: isMobile ? '28px' : '30px',
                borderRadius: '50%',
                border: isPersonaAdded
                  ? '1.5px solid #6b5f93'
                    : '1.5px solid rgba(107, 95, 147, 0.65)',
                background: isPersonaAdded
                  ? 'rgba(107, 95, 147, 0.16)'
                  : isAddPersonaHovered
                  ? 'rgba(107, 95, 147, 0.09)'
                  : 'transparent',
                color: isPersonaAdded ? '#6b5f93' : 'rgba(107, 95, 147, 0.75)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: isOwnPersona ? 'not-allowed' : (isLikeLoading ? 'wait' : 'pointer'),
                transition: 'background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, transform 0.12s ease',
                transform: isAddPersonaHovered && !isPersonaAdded && !isOwnPersona ? 'scale(1.1)' : 'scale(1)',
                padding: 0,
                outline: 'none',
                flexShrink: 0,
                opacity: isOwnPersona ? 0.85 : (isLikeLoading ? 0.55 : 1),
                boxShadow: isPersonaAdded && isAddPersonaHovered ? '0 0 0 3px rgba(107, 95, 147, 0.18)' : 'none',
              }}
            >
              {isPersonaAdded
                ? <i className="bi bi-check-lg" style={{ fontSize: isMobile ? '0.78rem' : '0.84rem' }}></i>
                : <i className="bi bi-plus-lg" style={{ fontSize: isMobile ? '0.78rem' : '0.84rem' }}></i>
              }
            </button>
          ) : (
            <div className="d-flex align-items-center ms-auto" style={{ gap: isMobile ? '0.55rem' : '0.7rem', flexShrink: 0 }}>
              <button
                onClick={handleLike}
                onMouseEnter={() => setIsLikeHovered(true)}
                onMouseLeave={() => setIsLikeHovered(false)}
                title={isLiked ? '取消点赞' : '点赞'}
                disabled={isLikeLoading}
                style={{
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  padding: 0,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.2rem',
                  cursor: isLikeLoading ? 'wait' : 'pointer',
                  color: isLiked || isLikeHovered ? '#e53935' : '#6c757d',
                  opacity: isLikeLoading ? 0.55 : 1,
                  transition: 'color 0.16s ease, opacity 0.2s ease',
                  fontSize: isMobile ? '0.63rem' : '0.68rem',
                }}
              >
                <i className={`bi ${isLiked ? 'bi-heart-fill' : 'bi-heart'}`} style={{ fontSize: isMobile ? '0.6rem' : '0.65rem' }}></i>
                {likeCount.toLocaleString()}
              </button>
              <span className="d-flex align-items-center" style={{ gap: '0.2rem', opacity: typeof views === 'number' && views === 0 ? 0.5 : 1, transition: 'opacity 0.2s ease' }}>
                <i
                  className={
                    type === 'character' && typeof views === 'number' && views > 100
                      ? 'bi bi-fire text-danger'
                      : 'bi bi-chat'
                  }
                  style={{ fontSize: isMobile ? '0.6rem' : '0.65rem', fontWeight: 300 }}
                ></i>
                {typeof views === 'number' ? views.toLocaleString() : 0}
              </span>
            </div>
          )}
        </div>

        {is_forkable && (
          <button
            onClick={handleViewDetail}
            onMouseEnter={() => setIsDetailCtaActive(true)}
            onMouseLeave={() => setIsDetailCtaActive(false)}
            onFocus={() => setIsDetailCtaActive(true)}
            onBlur={() => setIsDetailCtaActive(false)}
            className="w-100 btn btn-sm"
            style={{
              fontSize: isMobile ? '0.64rem' : '0.68rem',
              padding: isMobile ? '0.25rem 0.45rem' : '0.28rem 0.5rem',
              background: isDetailCtaActive ? 'rgba(115, 107, 146, 0.16)' : 'rgba(115, 107, 146, 0.08)',
              color: isDetailCtaActive ? '#584a82' : '#6b5f93',
              border: isDetailCtaActive ? '1px solid rgba(115, 107, 146, 0.9)' : '1px solid rgba(115, 107, 146, 0.55)',
              borderRadius: '0.375rem',
              fontWeight: 600,
              cursor: 'pointer',
              outline: 'none',
              boxShadow: isDetailCtaActive ? '0 0 0 3px rgba(115, 107, 146, 0.2)' : 'none',
              transform: isDetailCtaActive ? 'translateY(-1px)' : 'translateY(0)',
              transition: 'background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease',
            }}
          >
            <i className="bi bi-info-circle me-1"></i>
            查看详情
          </button>
        )}
      </div>
    </article>
  );
}
