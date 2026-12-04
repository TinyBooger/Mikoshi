import React from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { useContext } from 'react';
import { AuthContext } from './AuthProvider';
import defaultPic from '../assets/images/default-picture.png';
import defaultAvatar from '../assets/images/default-avatar.png';
import defaultScene from '../assets/images/default-scene.svg';

export default function InfoCard({
  character,
  scene,
  persona,
  creatorHover,
  setCreatorHover,
  onCreatorClick,
  chatCount,
  hasLiked,
  onLike,
  showFullTagline,
  setShowFullTagline,
  onLeft,
  onRight,
  showLeft = true,
  showRight = true,
  leftLabel = 'Scene',
  rightLabel = 'Persona',
  isPlaceholder = false,
  compact = false,
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { userData, sessionToken } = useContext(AuthContext);
  // Pick the first non-null entity, prioritizing scene over character
  const entity = scene || character || {};
  // Determine entity type for field mapping (mutually exclusive: scene > character)
  const entityType = scene ? 'scene' : character ? 'character' : null;
  const fallbackPicture = entityType === 'scene' ? defaultScene : defaultPic;
  const resolvedAvatar = entity.avatar_picture || entity.picture;
  const resolvedPortrait = entityType === 'character' && entity.picture
    ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(entity.picture).replace(/^\//, '')}`
    : null;
  const resolvedName = entity.name;
  const resolvedCreatorName = entity.creator_name;
  const resolvedCreatorId = entity.creator_id;
  const creatorAvatarRaw =
    entity.creator_profile_pic ||
    entity.creator_avatar ||
    entity.creator_avatar_picture ||
    (typeof entity.creator_name === 'object'
      ? entity.creator_name?.profile_pic || entity.creator_name?.avatar || entity.creator_name?.avatar_picture
      : null);
  const creatorAvatar = creatorAvatarRaw
    ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(creatorAvatarRaw).replace(/^\//, '')}`
    : defaultAvatar;
  // For chatCount/views: all have 'views', fallback to chatCount prop
  const resolvedChatCount = typeof entity.views === 'number' ? entity.views : chatCount;
  const resolvedTags = entity.tags || [];
  // Tagline: 'tagline' for character, 'intro' for scene
  let resolvedTagline = '';
  if (entityType === 'character') {
    resolvedTagline = entity.tagline || '';
  } else if (entityType === 'scene') {
    resolvedTagline = entity.intro || '';
  }
  // Likes: read directly from entity.likes, but manage local state for instant UI update
  const initialLikeCount = typeof entity.likes === 'number' ? entity.likes : 0;
  const [likeCount, setLikeCount] = React.useState(initialLikeCount);
  // Track previous entity id to reset likeCount if entity changes
  React.useEffect(() => {
    setLikeCount(initialLikeCount);
  }, [initialLikeCount, entity.id]);
  // Local hover state for the name link to EntityDetailPage
  const [nameHover, setNameHover] = React.useState(false);
  const [showCompactDetails, setShowCompactDetails] = React.useState(false);
  React.useEffect(() => {
    setShowCompactDetails(false);
  }, [entity.id]);
  // Navigate to EntityDetailPage (:type/:id route), same as DiscoverMasonryCard's 查看详情 button.
  // Only clickable for your own characters and forkable/open-source characters; otherwise it's
  // unclickable here, and EntityDetailPage itself enforces the same gate for direct/ungated access.
  const hasEntity = Boolean(entityType && entity.id);
  const isOwn = Boolean(userData?.id && entity.creator_id && String(userData.id) === String(entity.creator_id));
  const canOpenDetail = hasEntity && (isOwn || !!entity.is_forkable);
  const handleOpenDetail = () => {
    if (!canOpenDetail) return;
    navigate(`/${entityType}/${entity.id}`);
  };

  if (compact) {
    const likeButton = (
      <button
        type="button"
        onClick={() => {
          if (hasLiked && hasLiked[entityType]) {
            setLikeCount((count) => Math.max(0, count - 1));
          } else {
            setLikeCount((count) => count + 1);
          }
          onLike();
        }}
        aria-label={`${hasLiked && hasLiked[entityType] ? 'Unlike' : 'Like'} ${resolvedName || 'character'}`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: 0,
          border: 0,
          background: 'transparent',
          color: '#777',
          fontSize: '0.72rem',
          cursor: 'pointer',
        }}
      >
        <i
          className={`bi ${(hasLiked && hasLiked[entityType]) ? 'bi-heart-fill' : 'bi-heart'}`}
          style={{ color: '#e53935' }}
        />
        <span>{likeCount} likes</span>
      </button>
    );

    return (
      <div style={{ marginBottom: 0 }}>
        {showCompactDetails && resolvedPortrait && (
          <img
            src={resolvedPortrait}
            alt={`${resolvedName || 'Character'} portrait`}
            style={{
              display: 'block',
              width: '100%',
              height: 'auto',
              marginBottom: 10,
              borderRadius: 10,
              objectFit: 'contain',
            }}
          />
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          {!(showCompactDetails && resolvedPortrait) && (
            <img
              src={resolvedAvatar ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(resolvedAvatar).replace(/^\//, '')}` : fallbackPicture}
              alt={resolvedName || 'Avatar'}
              title={canOpenDetail ? resolvedName : undefined}
              onClick={canOpenDetail ? handleOpenDetail : undefined}
              style={{
                width: 48,
                height: 48,
                flexShrink: 0,
                objectFit: 'cover',
                borderRadius: '50%',
                border: '2px solid #e9ecef',
                cursor: canOpenDetail ? 'pointer' : 'default',
              }}
            />
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
              <div
                onClick={canOpenDetail ? handleOpenDetail : undefined}
                onMouseEnter={() => canOpenDetail && setNameHover(true)}
                onMouseLeave={() => setNameHover(false)}
                title={canOpenDetail ? resolvedName : undefined}
                style={{
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontWeight: 700,
                  color: nameHover ? '#5f4f8a' : '#18191a',
                  fontSize: '0.9rem',
                  cursor: canOpenDetail ? 'pointer' : 'default',
                  textDecoration: nameHover ? 'underline' : 'none',
                }}
              >
                {isPlaceholder ? <span style={{ color: '#bbb', fontStyle: 'italic' }}>{t('info_card.no_selection', { name: resolvedName })}</span> : resolvedName}
              </div>
              {(resolvedPortrait || resolvedCreatorName || resolvedTagline || resolvedTags.length > 0) && (
                <button
                  type="button"
                  aria-expanded={showCompactDetails}
                  aria-label={showCompactDetails ? '收起角色图片和详情' : '展开角色图片和详情'}
                  title={showCompactDetails ? '收起角色图片和详情' : '展开角色图片和详情'}
                  onClick={() => setShowCompactDetails((shown) => !shown)}
                  style={{
                    flexShrink: 0,
                    marginLeft: 'auto',
                    padding: '2px 4px',
                    border: 0,
                    borderRadius: 6,
                    background: 'transparent',
                    color: '#777',
                    cursor: 'pointer',
                    lineHeight: 1,
                  }}
                >
                  <i className={`bi bi-chevron-${showCompactDetails ? 'up' : 'down'}`} />
                </button>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 4, color: '#777', fontSize: '0.72rem', lineHeight: 1.2 }}>
              {typeof resolvedChatCount === 'number' && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <i className="bi bi-chat" />
                  {resolvedChatCount} chats
                </span>
              )}
              {onLike ? likeButton : (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <i className="bi bi-heart" style={{ color: '#e53935' }} />
                  {likeCount} likes
                </span>
              )}
            </div>
          </div>
        </div>
        {showCompactDetails && (
          <div style={{ padding: resolvedPortrait ? '0.1rem 0 0' : '0.55rem 0 0 58px' }}>
            {resolvedCreatorName && (
              <div
                className="d-flex align-items-center"
                style={{
                  gap: '0.35rem',
                  width: '100%',
                  maxWidth: '100%',
                  cursor: resolvedCreatorId ? 'pointer' : 'default',
                  padding: '0.18rem 0.55rem 0.18rem 0.3rem',
                  borderRadius: '999px',
                  color: creatorHover ? '#5f4f8a' : '#6c757d',
                  background: creatorHover ? 'rgba(115, 107, 146, 0.12)' : 'transparent',
                  transition: 'background-color 0.16s ease, color 0.16s ease',
                  marginBottom: resolvedTagline || resolvedTags.length > 0 ? 2 : 0,
                }}
                title={resolvedCreatorName || '未知'}
                onClick={onCreatorClick}
                onMouseEnter={() => setCreatorHover && setCreatorHover(true)}
                onMouseLeave={() => setCreatorHover && setCreatorHover(false)}
              >
                <img
                  src={creatorAvatar}
                  alt={resolvedCreatorName || ''}
                  style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover', flexShrink: 0, border: '1px solid #e5e7eb' }}
                />
                <span
                  style={{
                    fontSize: '0.8rem',
                    fontWeight: 500,
                    lineHeight: 1.2,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    textDecoration: creatorHover ? 'underline' : 'none',
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  {resolvedCreatorName}
                </span>
              </div>
            )}
            {resolvedTagline && (
              <div style={{ color: '#888', fontStyle: 'italic', fontSize: '0.78rem', lineHeight: 1.4 }}>
                “{resolvedTagline}”
              </div>
            )}
            {resolvedTags.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: resolvedTagline ? 6 : 0 }}>
                {resolvedTags.map((tag, i) => (
                  <button
                    key={i}
                    type="button"
                    onClick={() => navigate(`/search?q=${encodeURIComponent(tag)}`)}
                    aria-label={`Search tag ${tag}`}
                    style={{
                      padding: '0.12rem 0.5rem',
                      border: '1px solid #e9ecef',
                      borderRadius: '1rem',
                      background: '#f5f6fa',
                      color: '#232323',
                      fontSize: '0.68rem',
                      lineHeight: 1.2,
                      cursor: 'pointer',
                    }}
                  >
                    #{tag}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <div style={{ marginBottom: '1.6rem' }}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <img
            src={resolvedAvatar ? `${window.API_BASE_URL.replace(/\/$/, '')}/${resolvedAvatar.replace(/^\//, '')}` : fallbackPicture}
            alt={resolvedName || 'Avatar'}
            title={canOpenDetail ? resolvedName : undefined}
            onClick={canOpenDetail ? handleOpenDetail : undefined}
            style={{ width: 90, height: 90, objectFit: 'cover', borderRadius: '50%', border: '2.4px solid #e9ecef', boxShadow: '0 2px 8px rgba(0,0,0,0.06)', marginRight: 14, cursor: canOpenDetail ? 'pointer' : 'default' }}
          />
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', justifyContent: 'center', width: '100%' }}>
            <div
              onClick={canOpenDetail ? handleOpenDetail : undefined}
              onMouseEnter={() => canOpenDetail && setNameHover(true)}
              onMouseLeave={() => setNameHover(false)}
              title={canOpenDetail ? resolvedName : undefined}
              style={{ fontWeight: 700, color: nameHover ? '#5f4f8a' : '#18191a', fontSize: '1.02rem', letterSpacing: '0.2px', marginBottom: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: 1.2, width: '100%', cursor: canOpenDetail ? 'pointer' : 'default', textDecoration: nameHover ? 'underline' : 'none', transition: 'color 0.16s ease, text-decoration-color 0.16s ease' }}
            >
              {isPlaceholder ? <span style={{ color: '#bbb', fontStyle: 'italic' }}>{t('info_card.no_selection', { name: resolvedName })}</span> : resolvedName}
            </div>
            <div
              className="d-flex align-items-center"
              style={{
                gap: '0.35rem',
                width: '100%',
                maxWidth: '100%',
                cursor: resolvedCreatorId ? 'pointer' : 'default',
                padding: '0.18rem 0.55rem 0.18rem 0.3rem',
                borderRadius: '999px',
                color: creatorHover ? '#5f4f8a' : '#6c757d',
                background: creatorHover ? 'rgba(115, 107, 146, 0.12)' : 'transparent',
                transition: 'background-color 0.16s ease, color 0.16s ease',
                marginBottom: 2,
              }}
              title={resolvedCreatorName || '未知'}
              onClick={onCreatorClick}
              onMouseEnter={() => setCreatorHover && setCreatorHover(true)}
              onMouseLeave={() => setCreatorHover && setCreatorHover(false)}
            >
              <img
                src={creatorAvatar}
                alt={resolvedCreatorName || ''}
                style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover', flexShrink: 0, border: '1px solid #e5e7eb' }}
              />
              <span
                style={{
                  fontSize: '0.8rem',
                  fontWeight: 500,
                  lineHeight: 1.2,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  textDecoration: creatorHover ? 'underline' : 'none',
                  flex: 1,
                  minWidth: 0
                }}
              >
                {resolvedCreatorName || '未知'}
              </span>
            </div>
            {typeof resolvedChatCount === 'number' && (
              <div style={{ color: '#888', fontSize: 13, display: 'flex', alignItems: 'center', marginBottom: 2 }}>
                <i className="bi bi-chat me-1"></i> {resolvedChatCount} chats
              </div>
            )}
            {onLike && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', marginBottom: 2 }}>
                <button
                  onClick={() => {
                    // If already liked, unlike and decrement; else like and increment
                    if (hasLiked && hasLiked[entityType]) {
                      setLikeCount(c => Math.max(0, c - 1));
                    } else {
                      setLikeCount(c => c + 1);
                    }
                    onLike();
                  }}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    outline: 'none',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 3,
                    cursor: 'pointer',
                    opacity: 1,
                    padding: '0.1rem 0.2rem',
                    fontSize: '1.05rem',
                    minHeight: 0,
                    minWidth: 0,
                    boxShadow: 'none',
                    marginLeft: 0
                  }}
                >
                  <i className={`bi ${(hasLiked && hasLiked[entityType]) ? 'bi-heart-fill' : 'bi-heart'}`} style={{ fontSize: 18, color: '#e53935', verticalAlign: 'middle' }}></i>
                  <span style={{ fontWeight: 600, fontSize: '0.78rem', marginLeft: 2 }}>{likeCount}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      {resolvedTagline && (
        <div style={{ textAlign: 'center', color: '#888', marginBottom: 19, fontStyle: 'italic', fontSize: '0.86rem', position: 'relative' }}>
          {resolvedTagline.length > 80 && setShowFullTagline ? (
            <>
              <span>
                "{showFullTagline ? resolvedTagline : resolvedTagline.slice(0, 80) + '...'}"
              </span>
              <br />
              <button
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#1976d2',
                  cursor: 'pointer',
                  fontSize: '0.82rem',
                  marginTop: 2,
                  padding: 0,
                  textDecoration: 'underline',
                }}
                onClick={() => setShowFullTagline(v => !v)}
              >
                {showFullTagline ? t('info_card.show_less') : t('info_card.show_more')}
              </button>
            </>
          ) : (
            <>"{resolvedTagline}"</>
          )}
        </div>
      )}
      {resolvedTags.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 4 }}>
              {resolvedTags.map((tag, i) => (
            <button
              key={i}
              onClick={() => navigate(`/search?q=${encodeURIComponent(tag)}`)}
              className="btn"
              aria-label={`Search tag ${tag}`}
              style={{
                background: '#f5f6fa',
                color: '#232323',
                border: '1px solid #e9ecef',
                borderRadius: '1rem',
                fontWeight: 500,
                fontSize: '0.68rem',
                padding: '0.12rem 0.6rem',
                marginBottom: 1,
                lineHeight: 1.2,
                letterSpacing: '0.01em',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}
            >
              #{tag}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
