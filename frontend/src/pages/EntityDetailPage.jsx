import React, { useEffect, useState, useContext } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { AuthContext } from '../components/AuthProvider';
import PageWrapper from '../components/PageWrapper';
import FloatingLoginReminder from '../components/FloatingLoginReminder';
import { useToast } from '../components/ToastProvider';
import PrimaryButton from '../components/PrimaryButton';
import SecondaryButton from '../components/SecondaryButton';
import ContentReportModal from '../components/ContentReportModal';
import ConfirmModal from '../components/ConfirmModal';
import ShareCharacterDialog from '../components/share/ShareCharacterDialog';
import defaultPicture from '../assets/images/default-picture.png';
import defaultAvatar from '../assets/images/default-avatar.png';
import defaultScene from '../assets/images/default-scene.svg';
import { normalizeExampleMessage } from '../utils/exampleMessages';

export default function EntityDetailPage() {
  const { t } = useTranslation();
  const { type, id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { sessionToken, userData } = useContext(AuthContext);
  const toast = useToast();
  const queryClient = useQueryClient();
  const isProUser = !!userData?.is_pro;
  
  const [entity, setEntity] = useState(null);
  const [loading, setLoading] = useState(true);
  // A card that navigates here hands over the entity it already rendered, so the
  // detail page paints its real content on the first frame and only the full
  // record is fetched behind it.
  const previewEntity = (() => {
    const preview = location.state?.preview;
    if (!preview || String(preview.id) !== String(id)) return null;
    if (preview.type && preview.type !== type && `${preview.type}s` !== type) return null;
    return preview;
  })();
  const [liked, setLiked] = useState(Boolean(previewEntity?.liked));
  const [isMobile, setIsMobile] = useState(window.innerWidth < 600);
  const [isCreatorHovered, setIsCreatorHovered] = useState(false);
  const [isForkableBadgeHovered, setIsForkableBadgeHovered] = useState(false);
  const [isForkHovered, setIsForkHovered] = useState(false);
  const [isFollowing, setIsFollowing] = useState(false);
  const [followLoading, setFollowLoading] = useState(false);
  const [showProblemReport, setShowProblemReport] = useState(false);
  const [reportIconHovered, setReportIconHovered] = useState(false);
  const [showShareCharacter, setShowShareCharacter] = useState(false);
  const [shareIconHovered, setShareIconHovered] = useState(false);
  const [contentAppeals, setContentAppeals] = useState([]);
  const [appealsLoading, setAppealsLoading] = useState(false);
  const [showAppealHistory, setShowAppealHistory] = useState(false);
  const [showForkAdvancedConfirm, setShowForkAdvancedConfirm] = useState(false);

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 600);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Validate type
  const validTypes = ['character', 'persona', 'scene'];
  if (!validTypes.includes(type)) {
    navigate('/');
    return null;
  }

  // Fetch entity data
  useEffect(() => {
    if (!id) {
      navigate('/');
      return;
    }

    setEntity(previewEntity);
    setLoading(true);
    let endpoint = '';
    if (type === 'character') {
      endpoint = `${window.API_BASE_URL}/api/character/${id}`;
    } else if (type === 'persona') {
      endpoint = `${window.API_BASE_URL}/api/personas/${id}`;
    } else if (type === 'scene') {
      endpoint = `${window.API_BASE_URL}/api/scenes/${id}`;
    }

    fetch(endpoint, {
      headers: sessionToken ? { Authorization: sessionToken } : {},
    })
      .then(res => {
        if (!res.ok) {
          throw new Error('Failed to fetch entity');
        }
        return res.json();
      })
      .then(data => {
        setEntity(data);
        if (typeof data?.liked === 'boolean') setLiked(data.liked);
        setLoading(false);
      })
      .catch(err => {
        console.error(err);
        toast.show('加载实体失败', { type: 'error' });
        navigate('/');
      });
  }, [type, id, sessionToken, navigate]);

  const requireLogin = () => {
    navigate('/login', { state: { from: location.pathname + location.search } });
  };

  // Check if user has liked this entity
  useEffect(() => {
    if (!entity || !sessionToken) return;

    const params = new URLSearchParams();
    if (type === 'character') {
      params.append('character_id', String(entity.id));
    } else if (type === 'persona') {
      params.append('persona_id', String(entity.id));
    } else if (type === 'scene') {
      params.append('scene_id', String(entity.id));
    }

    if (![...params.keys()].length) return;

    fetch(`${window.API_BASE_URL}/api/is-liked-multi?${params.toString()}`, {
      credentials: 'include',
      headers: { 'Authorization': sessionToken }
    })
      .then(res => res.json())
      .then(data => {
        const likedValue = data?.[type]?.liked;
        setLiked(!!likedValue);
      })
      .catch(() => setLiked(false));
  }, [entity, type, sessionToken]);

  // Fetch content ban appeals when the entity is banned and user is owner/admin
  useEffect(() => {
    if (!entity || !sessionToken) return;
    const ownerOrAdmin = userData?.id === entity.creator_id || userData?.is_admin;
    if (!ownerOrAdmin) return;
    if (!entity.moderation_status && contentAppeals.length === 0) return; // only fetch if banned or already loaded
    setAppealsLoading(true);
    fetch(`${window.API_BASE_URL}/api/content-ban-appeal/${type}/${id}`, {
      headers: { Authorization: sessionToken },
    })
      .then(res => (res.ok ? res.json() : []))
      .then(data => setContentAppeals(Array.isArray(data) ? data : []))
      .catch(() => setContentAppeals([]))
      .finally(() => setAppealsLoading(false));
  }, [entity?.moderation_status, entity?.creator_id, sessionToken, type, id, userData]);

  // Fetch follow status for the creator
  useEffect(() => {
    if (!entity?.creator_id || !sessionToken) return;
    if (userData && userData.id === entity.creator_id) return;
    fetch(`${window.API_BASE_URL}/api/users/me/following-ids`, {
      headers: { Authorization: sessionToken },
    })
      .then(res => res.json())
      .then(data => setIsFollowing((data.following_ids || []).includes(entity.creator_id)))
      .catch(() => {});
  }, [entity?.creator_id, sessionToken, userData]);

  const handleFollowToggle = async () => {
    if (!sessionToken) {
      requireLogin();
      return;
    }
    if (!entity?.creator_id || followLoading) return;
    setFollowLoading(true);
    try {
      const method = isFollowing ? 'DELETE' : 'POST';
      const res = await fetch(`${window.API_BASE_URL}/api/users/${entity.creator_id}/follow`, {
        method,
        headers: { Authorization: sessionToken },
      });
      if (res.ok) setIsFollowing(f => !f);
    } catch { /* ignore */ } finally {
      setFollowLoading(false);
    }
  };

  const handleLike = async ({ errorMessage = '点赞失败' } = {}) => {
    if (!sessionToken) {
      requireLogin();
      return;
    }
    if (!entity) return;

    const prevLiked = liked;
    const prevLikes = typeof entity.likes === 'number' ? entity.likes : 0;
    const nextLiked = !prevLiked;
    const nextLikes = Math.max(0, prevLikes + (nextLiked ? 1 : -1));

    // Keep interaction snappy like InfoCard: reflect state change immediately.
    setLiked(nextLiked);
    setEntity((prev) => (prev ? { ...prev, likes: nextLikes } : prev));

    const action = nextLiked ? 'like' : 'unlike';
    const endpoint = `${window.API_BASE_URL}/api/${action}/${type}/${entity.id}`;

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Authorization': sessionToken }
      });

      if (!res.ok) {
        throw new Error('Failed to like entity');
      }

      const data = await res.json();

      setLiked(nextLiked);
      // Keep the browse overlay cache in step so cards reflect the new state.
      queryClient.invalidateQueries({ queryKey: ['interactions', 'liked', type] });

      if (typeof data?.likes === 'number') {
        setEntity((prev) => (prev ? { ...prev, likes: data.likes } : prev));
      }
    } catch (err) {
      setLiked(prevLiked);
      setEntity((prev) => (prev ? { ...prev, likes: prevLikes } : prev));
      console.error(err);
      toast.show(errorMessage, { type: 'error' });
    }
  };

  // For personas, "liking" is what puts them into 我的自设, so the shortcut
  // button reuses the same like/unlike route to stay consistent with the cards.
  const handleAddToMyPersonas = () => {
    handleLike({ errorMessage: liked ? '从我的自设移除失败' : '添加到我的自设失败' });
  };

  const handleEdit = () => {
    if (!entity || String(userData?.id) !== String(entity.creator_id)) {
      toast.show('您只能编辑自己创建的内容。', { type: 'error' });
      return;
    }
    if (type === 'character') {
      navigate(`/character/edit/${id}`);
    } else if (type === 'persona') {
      navigate(`/persona/edit/${id}`);
    } else if (type === 'scene') {
      navigate(`/scene/edit/${id}`);
    }
  };

  const handleChat = () => {
    if (type === 'character') {
      navigate(`/chat?character=${id}`);
    } else if (type === 'scene') {
      navigate(`/chat?scene=${id}`);
    }
  };

  const doForkNavigate = () => {
    if (type === 'character') {
      navigate(`/character/fork/${id}`);
    } else if (type === 'persona') {
      navigate(`/persona/fork/${id}`);
    } else if (type === 'scene') {
      navigate(`/scene/fork/${id}`);
    }
  };

  const handleFork = () => {
    if (!entity.is_forkable) return;

    if (type === 'character' && entity?.context_label === 'advanced' && !isProUser) {
      setShowForkAdvancedConfirm(true);
      return;
    }

    doForkNavigate();
  };

  // Only block on a spinner when there is nothing to show yet. A previewed
  // entity keeps the page painted while the full record loads.
  if (loading && !entity) {
    return (
      <PageWrapper>
        <div className="d-flex justify-content-center align-items-center" style={{ height: '50vh' }}>
          <div className="spinner-border" role="status">
            <span className="visually-hidden">Loading...</span>
          </div>
        </div>
      </PageWrapper>
    );
  }

  if (!entity) {
    return null;
  }

  const isOwner = userData?.id === entity.creator_id;
  const isAppealUnderReview = !!entity?.appeal_under_review;
  const disableEditForAppealReview = isOwner && !!entity?.moderation_status && isAppealUnderReview;
  const picture = entity.picture
    ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(entity.picture).replace(/^\//, '')}`
    : type === 'persona' ? defaultAvatar : type === 'scene' ? defaultScene : defaultPicture;
  const creatorAvatar = entity.creator_profile_pic
    ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(entity.creator_profile_pic).replace(/^\//, '')}`
    : defaultAvatar;

  const handleCreatorClick = () => {
    if (entity.creator_id) {
      navigate(`/profile/${encodeURIComponent(entity.creator_id)}`);
    }
  };

  // Get description based on entity type
  let description = '';
  if (type === 'character') {
    description = entity.description || '';
  } else if (type === 'persona') {
    description = entity.description || '';
  } else if (type === 'scene') {
    description = entity.description || '';
  }

  // Get secondary info based on type
  let secondaryInfo = '';
  if (type === 'character') {
    secondaryInfo = entity.tagline || '';
  } else if (type === 'persona' || type === 'scene') {
    secondaryInfo = entity.intro || '';
  }

  const sectionTitleWrapStyle = {
    borderBottom: '1px solid #f0f0f0',
    paddingBottom: '0.55rem',
    marginBottom: '0.6rem'
  };

  const sectionTitleStyle = {
    margin: 0,
    fontSize: '1.125rem',
    fontWeight: 700,
    lineHeight: 1.25,
    color: '#000'
  };

  const sectionBodyStyle = {
    whiteSpace: 'pre-wrap',
    lineHeight: 1.68,
    color: '#444',
    fontSize: '0.94rem',
    marginBottom: 0
  };

  return (
    <PageWrapper>
      <FloatingLoginReminder />
      <div 
        className="container py-4"
        style={{
          maxWidth: '900px',
          margin: '0 auto'
        }}
      >
        {/* Moderation notice banners */}
        {entity.moderation_status === 'restricted' && (() => {
          const hasPending = isAppealUnderReview;
          return (
            <div
              className="d-flex align-items-start gap-3 mb-4 p-3"
              style={{ background: '#fffbeb', border: '1px solid #f59e0b', borderRadius: '10px' }}
            >
              <i className="bi bi-eye-slash-fill" style={{ color: '#d97706', fontSize: '1.1rem', flexShrink: 0, marginTop: '2px' }}></i>
              <div className="flex-grow-1">
                <div style={{ fontWeight: 700, color: '#92400e', marginBottom: '2px' }}>
                  内容可见性已限制
                </div>
                <div style={{ fontSize: '0.88rem', color: '#78350f', marginBottom: isOwner && hasPending ? '0.6rem' : 0 }}>
                  {isOwner
                    ? '您的内容因违反社区规范，已被限制在公开推荐及搜索中显示。仍可通过本链接访问，但不会出现在浏览或推荐页面中。点击“编辑”可修改内容并提交申诉。'
                    : '此内容目前不在公开推荐列表中，但可通过此链接访问。'}
                </div>
                {isOwner && hasPending && (
                  <span className="badge bg-secondary" style={{ fontSize: '0.82rem' }}>
                    <i className="bi bi-hourglass-split me-1"></i>
                    申诉审核中
                  </span>
                )}
              </div>
            </div>
          );
        })()}
        {entity.moderation_status === 'takedown' && (() => {
          const hasPending = isAppealUnderReview;
          return (
            <div
              className="d-flex align-items-start gap-3 mb-4 p-3"
              style={{ background: '#fff1f2', border: '1px solid #f43f5e', borderRadius: '10px' }}
            >
              <i className="bi bi-ban" style={{ color: '#e11d48', fontSize: '1.1rem', flexShrink: 0, marginTop: '2px' }}></i>
              <div className="flex-grow-1">
                <div style={{ fontWeight: 700, color: '#9f1239', marginBottom: '2px' }}>
                  内容已被下架
                </div>
                <div style={{ fontSize: '0.88rem', color: '#881337', marginBottom: isOwner && hasPending ? '0.6rem' : 0 }}>
                  {isOwner
                    ? '您的内容因违反社区规范已被下架，其他用户无法访问。点击“编辑”可修改内容并提交申诉，由管理员审核。'
                    : '此内容因违反社区规范已被下架，其他用户无法访问。'}
                </div>
                {isOwner && hasPending && (
                  <span className="badge bg-secondary" style={{ fontSize: '0.82rem' }}>
                    <i className="bi bi-hourglass-split me-1"></i>
                    申诉审核中
                  </span>
                )}
              </div>
            </div>
          );
        })()}

        {/* Header with image and basic info */}
        <div className="row mb-5">
          <div className={isMobile ? 'col-12 mb-3' : 'col-md-4'}>
            <img 
              src={picture}
              alt={entity.name}
              style={{
                width: '100%',
                aspectRatio: '4/5',
                objectFit: 'cover',
                borderRadius: '12px',
                boxShadow: '0 2px 8px rgba(0,0,0,0.1)'
              }}
            />
          </div>
          <div className={isMobile ? 'col-12' : 'col-md-8'}>
            <div className="d-flex justify-content-between align-items-start mb-4">
              <div>
                <div className="d-flex align-items-center flex-wrap" style={{ gap: '8px', marginBottom: '12px' }}>
                  <h1
                    className="mb-0"
                    style={{
                      fontSize: isMobile ? '1.72rem' : '2.4rem',
                      fontWeight: 800,
                      lineHeight: 1.15,
                      letterSpacing: '-0.02em'
                    }}
                  >
                    {entity.name}
                  </h1>
                  {entity.is_forkable && (
                    <div
                      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}
                      onMouseEnter={() => setIsForkableBadgeHovered(true)}
                      onMouseLeave={() => setIsForkableBadgeHovered(false)}
                    >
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
                          display: 'inline-flex',
                          alignItems: 'center'
                        }}
                      >
                        <i className="bi bi-diagram-3-fill" style={{ fontSize: '0.5rem' }}></i>
                      </span>
                      {isForkableBadgeHovered && (
                        <span
                          style={{
                            position: 'absolute',
                            top: '100%',
                            left: '50%',
                            transform: 'translateX(-50%)',
                            marginTop: '6px',
                            background: 'rgba(17, 24, 39, 0.94)',
                            color: '#fff',
                            padding: '4px 8px',
                            borderRadius: '6px',
                            fontSize: '0.72rem',
                            fontWeight: 500,
                            whiteSpace: 'nowrap',
                            zIndex: 10,
                            pointerEvents: 'none',
                          }}
                        >
                          允许二创
                        </span>
                      )}
                    </div>
                  )}
                </div>
                <div
                  role="button"
                  onClick={handleCreatorClick}
                  onMouseEnter={() => setIsCreatorHovered(true)}
                  onMouseLeave={() => setIsCreatorHovered(false)}
                  className="d-flex align-items-center gap-2 mb-2"
                  style={{
                    cursor: 'pointer',
                    width: 'fit-content',
                    borderRadius: '999px',
                    padding: '4px 8px 4px 4px',
                    backgroundColor: isCreatorHovered ? 'rgba(0, 0, 0, 0.04)' : 'transparent',
                    transform: isCreatorHovered ? 'translateY(-1px)' : 'translateY(0)',
                    transition: 'background-color 0.18s ease, transform 0.18s ease'
                  }}
                >
                  <img
                    src={creatorAvatar}
                    alt={entity.creator_name || ''}
                    style={{
                      width: '28px',
                      height: '28px',
                      borderRadius: '50%',
                      objectFit: 'cover',
                      flexShrink: 0
                    }}
                  />
                  <span
                    className="text-muted"
                    style={{
                      fontSize: '0.92rem',
                      fontWeight: 600,
                      color: isCreatorHovered ? '#111827' : undefined,
                      textDecoration: isCreatorHovered ? 'underline' : 'none',
                      transition: 'color 0.18s ease, text-decoration-color 0.18s ease'
                    }}
                  >
                    {entity.creator_name || '未知'}
                  </span>
                </div>
                {/* Display forked_from information */}
                {entity.forked_from_id && entity.forked_from_name && (
                  <p className="text-muted mb-0" style={{ fontSize: '0.85rem' }}>
                    <i className="bi bi-code-fork me-1"></i>
                    基于此内容进行二次创作：{entity.forked_from_name}
                  </p>
                )}
                {/* Follow button — visible when not the owner */}
                {!isOwner && entity.creator_id && (
                  <div style={{ marginTop: '8px' }}>
                    <button
                      onClick={sessionToken ? handleFollowToggle : requireLogin}
                      disabled={!!sessionToken && followLoading}
                      style={{
                        padding: '0.28rem 0.9rem',
                        fontSize: '0.78rem',
                        fontWeight: 500,
                        borderRadius: '999px',
                        border: 'none',
                        background: isFollowing ? 'rgba(200,193,225,0.18)' : 'rgba(200,193,225,0.55)',
                        backdropFilter: 'blur(6px)',
                        WebkitBackdropFilter: 'blur(6px)',
                        color: isFollowing ? '#a09abf' : '#736B92',
                        cursor: sessionToken && followLoading ? 'default' : 'pointer',
                        opacity: sessionToken && followLoading ? 0.5 : 1,
                        transition: 'background 0.18s ease, color 0.18s ease',
                        whiteSpace: 'nowrap',
                      }}
                      onMouseEnter={e => {
                        if (sessionToken && followLoading) return;
                        e.currentTarget.style.background = isFollowing ? 'rgba(200,193,225,0.32)' : 'rgba(200,193,225,0.78)';
                      }}
                      onMouseLeave={e => {
                        e.currentTarget.style.background = isFollowing ? 'rgba(200,193,225,0.18)' : 'rgba(200,193,225,0.55)';
                      }}
                    >
                      {isFollowing ? t('user_card.unfollow') : t('user_card.follow')}
                    </button>
                  </div>
                )}
              </div>
              <div
                className="d-flex align-items-center flex-shrink-0"
                style={{ gap: '0.1rem', marginLeft: '0.75rem' }}
              >
                <button
                  type="button"
                  onClick={() => setShowShareCharacter(true)}
                  title="分享角色卡片"
                  aria-label="分享角色卡片"
                  onMouseEnter={() => setShareIconHovered(true)}
                  onMouseLeave={() => setShareIconHovered(false)}
                  onFocus={() => setShareIconHovered(true)}
                  onBlur={() => setShareIconHovered(false)}
                  style={{
                    border: 'none',
                    background: shareIconHovered ? 'rgba(115,107,146,0.12)' : 'transparent',
                    color: '#736B92',
                    cursor: 'pointer',
                    fontSize: '1.2rem',
                    lineHeight: 1,
                    padding: '0.3rem',
                    borderRadius: 8,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    transition: 'background 0.16s',
                  }}
                >
                  <i
                    className="bi bi-reply-fill"
                    style={{ pointerEvents: 'none', transform: 'scaleX(-1)' }}
                  />
                </button>
                {!isOwner && (
                  <button
                    type="button"
                    onClick={sessionToken ? () => setShowProblemReport(true) : requireLogin}
                    title="举报"
                    aria-label="举报"
                    onMouseEnter={() => setReportIconHovered(true)}
                    onMouseLeave={() => setReportIconHovered(false)}
                    onFocus={() => setReportIconHovered(true)}
                    onBlur={() => setReportIconHovered(false)}
                    style={{
                      border: 'none',
                      background: reportIconHovered ? 'rgba(220,53,69,0.08)' : 'transparent',
                      color: '#dc3545',
                      cursor: 'pointer',
                      fontSize: '1.2rem',
                      lineHeight: 1,
                      padding: '0.3rem',
                      borderRadius: 8,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      transition: 'background 0.16s',
                    }}
                  >
                    <i
                      className={`bi ${reportIconHovered ? 'bi-exclamation-triangle-fill' : 'bi-exclamation-triangle'}`}
                      style={{ pointerEvents: 'none' }}
                    />
                  </button>
                )}
                {!entity.is_public && (
                  <span className="badge bg-secondary ms-3 mt-1">私密</span>
                )}
              </div>
            </div>

            {secondaryInfo && (
              <p
                className="mb-4"
                style={{
                  fontSize: '1rem',
                  fontStyle: 'italic',
                  fontWeight: 500,
                  color: '#5f6368',
                  lineHeight: 1.5
                }}
              >
                {secondaryInfo}
              </p>
            )}

            {/* Stats */}
            <div className="d-flex gap-2 flex-wrap mb-4">
              <div
                className="d-flex align-items-center"
                style={{
                  gap: '6px',
                  padding: '6px 10px',
                  borderRadius: '999px',
                  backgroundColor: '#f6f7f9'
                }}
              >
                <i className="bi bi-chat" style={{ fontSize: '0.9rem', color: '#57606a' }}></i>
                <span style={{ fontSize: '0.88rem', fontWeight: 600, color: '#30363d' }}>
                  {entity.views || 0}
                </span>
              </div>
              <button
                onClick={() => handleLike()}
                className="d-flex align-items-center"
                aria-label={liked ? '取消点赞' : '点赞'}
                style={{
                  gap: '6px',
                  padding: '6px 10px',
                  borderRadius: '999px',
                  backgroundColor: liked ? '#ffe9ec' : '#fff1f2',
                  border: 'none',
                  cursor: 'pointer',
                  transition: 'background-color 0.18s ease, transform 0.18s ease'
                }}
              >
                <i
                  className={`bi ${liked ? 'bi-heart-fill' : 'bi-heart'}`}
                  style={{ fontSize: '0.9rem', color: '#d73a49' }}
                ></i>
                <span style={{ fontSize: '0.88rem', fontWeight: 600, color: '#30363d' }}>
                  {entity.likes || 0}
                </span>
              </button>
            </div>

            {/* Tags */}
            {entity.tags && entity.tags.length > 0 && (
              <div className="mb-4 d-flex flex-wrap" style={{ gap: '6px' }}>
                {entity.tags.map((tag, idx) => {
                  const tagName = typeof tag === 'object' ? tag.name : tag;
                  return (
                    <span 
                      key={idx}
                      className="badge"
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
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center'
                      }}
                    >
                      #{tagName}
                    </span>
                  );
                })}
              </div>
            )}

            {/* Action buttons */}
            <div className="d-flex flex-column" style={{ gap: '10px' }}>
              <div className="d-flex flex-wrap align-items-center" style={{ gap: '8px' }}>
                {(type === 'character' || type === 'scene') && (
                  <PrimaryButton
                    onClick={handleChat}
                    style={{
                      background: '#a590dc',
                      color: '#ffffff',
                      border: '1px solid #9078cc',
                      boxShadow: '0 6px 14px rgba(117, 92, 182, 0.22)',
                      transition: 'background 0.18s ease, box-shadow 0.18s ease'
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = '#967fd2';
                      e.currentTarget.style.boxShadow = '0 8px 16px rgba(117, 92, 182, 0.28)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = '#a590dc';
                      e.currentTarget.style.boxShadow = '0 6px 14px rgba(117, 92, 182, 0.22)';
                    }}
                  >
                    <i className="bi bi-chat-dots me-2"></i>
                    开始聊天
                  </PrimaryButton>
                )}
                {type === 'persona' && !isOwner && (
                  <PrimaryButton
                    onClick={handleAddToMyPersonas}
                    aria-pressed={liked}
                    title={liked ? '已添加到我的自设' : '添加到我的自设'}
                    style={{
                      background: liked ? '#f4f1fb' : '#a590dc',
                      color: liked ? '#5b4b8a' : '#ffffff',
                      border: liked ? '1px solid #c9bfe6' : '1px solid #9078cc',
                      boxShadow: liked ? 'none' : '0 6px 14px rgba(117, 92, 182, 0.22)'
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = liked ? '#ebe5f8' : '#967fd2';
                      e.currentTarget.style.boxShadow = liked ? 'none' : '0 8px 16px rgba(117, 92, 182, 0.28)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = liked ? '#f4f1fb' : '#a590dc';
                      e.currentTarget.style.boxShadow = liked ? 'none' : '0 6px 14px rgba(117, 92, 182, 0.22)';
                    }}
                  >
                    <i className={`bi ${liked ? 'bi-bookmark-check-fill' : 'bi-bookmark-plus'} me-2`}></i>
                    {liked ? '已添加到我的自设' : '添加到我的自设'}
                  </PrimaryButton>
                )}
              </div>
            </div>

          </div>
        </div>

        {/* Fork & Edit — right-aligned row above the 设定/描述 section */}
        <div className="d-flex justify-content-end" style={{ marginBottom: '1rem' }}>
          <div className="d-flex flex-wrap align-items-center" style={{ gap: '8px' }}>
            <div
              style={{ position: 'relative', display: 'inline-flex' }}
              onMouseEnter={() => setIsForkHovered(true)}
              onMouseLeave={() => setIsForkHovered(false)}
            >
              <SecondaryButton
                onClick={handleFork}
                disabled={!entity.is_forkable}
                aria-label={!entity.is_forkable ? '该条目不允许二创' : '基于此角色创建二次创作版本，自动标注原作者及原角色。'}
                style={!entity.is_forkable ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
              >
                <span style={{ marginRight: '0.5rem', fontSize: '0.95em', lineHeight: 1 }}>⧉</span>
                复制并编辑
              </SecondaryButton>
              {isForkHovered && (
                <span
                  style={{
                    position: 'absolute',
                    top: '100%',
                    right: 0,
                    marginTop: '6px',
                    background: 'rgba(17, 24, 39, 0.94)',
                    color: '#fff',
                    padding: '5px 10px',
                    borderRadius: '6px',
                    fontSize: '0.72rem',
                    fontWeight: 500,
                    lineHeight: 1.45,
                    maxWidth: '260px',
                    whiteSpace: 'normal',
                    textAlign: 'left',
                    zIndex: 10,
                    pointerEvents: 'none',
                    boxShadow: '0 4px 12px rgba(0,0,0,0.2)',
                  }}
                >
                  {!entity.is_forkable ? '该条目不允许二创' : '基于此角色创建二次创作版本，自动标注原作者及原角色。'}
                </span>
              )}
            </div>
            {isOwner && (
              <SecondaryButton
                onClick={handleEdit}
                disabled={disableEditForAppealReview}
                title={disableEditForAppealReview ? '申诉审核中，暂时无法再次提交编辑申诉' : undefined}
                style={disableEditForAppealReview ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
              >
                <i className="bi bi-pencil me-2"></i>
                编辑
              </SecondaryButton>
            )}
          </div>
        </div>

        {/* Description section */}
        {description && (
          <div className="card mb-4">
            <div className="card-body">
              <div style={sectionTitleWrapStyle}>
                <h3 style={sectionTitleStyle}>
                  {type === 'character' 
                    ? '角色设定'
                    : '描述'}
                </h3>
              </div>
              <p style={sectionBodyStyle}>
                {description}
              </p>
            </div>
          </div>
        )}

        {/* Character-specific: Greetings and Sample Dialogue */}
        {type === 'character' && (
          <>
            {entity.greetings && Array.isArray(entity.greetings) && entity.greetings.filter(g => g !== '[IMPROVISE_GREETING]').length > 0 && (
              <div className="card mb-4">
                <div className="card-body">
                  <div style={sectionTitleWrapStyle}>
                    <h3 style={sectionTitleStyle}>
                      问候语
                    </h3>
                  </div>
                  {entity.greetings.filter(g => g !== '[IMPROVISE_GREETING]').map((g, idx) => (
                    <p key={idx} style={{ ...sectionBodyStyle, marginBottom: idx < entity.greetings.filter(g => g !== '[IMPROVISE_GREETING]').length - 1 ? '0.75rem' : 0 }}>
                      {g}
                    </p>
                  ))}
                </div>
              </div>
            )}
            {/* Backward compat for old single-string greeting */}
            {!entity.greetings && entity.greeting && entity.greeting !== '[IMPROVISE_GREETING]' && (
              <div className="card mb-4">
                <div className="card-body">
                  <div style={sectionTitleWrapStyle}>
                    <h3 style={sectionTitleStyle}>
                      问候语
                    </h3>
                  </div>
                  <p style={sectionBodyStyle}>
                    {entity.greeting}
                  </p>
                </div>
              </div>
            )}

            {normalizeExampleMessage(entity.example_messages).trim() && (
              <div className="card mb-4">
                <div className="card-body">
                  <div style={sectionTitleWrapStyle}>
                    <h3 style={sectionTitleStyle}>
                      示例对话
                    </h3>
                  </div>
                  <p style={{ ...sectionBodyStyle, whiteSpace: 'pre-wrap' }}>
                    {normalizeExampleMessage(entity.example_messages)}
                  </p>
                </div>
              </div>
            )}

          </>
        )}
      </div>
      {/* Appeal History — visible to owner and admin */}
      {(userData?.id === entity.creator_id || userData?.is_admin) && contentAppeals.length > 0 && (
        <div
          style={{
            maxWidth: '900px',
            margin: '0 auto',
            paddingBottom: '2rem',
            paddingLeft: '1rem',
            paddingRight: '1rem',
          }}
        >
          <button
            type="button"
            className="w-100 d-flex align-items-center justify-content-between mb-2"
            onClick={() => setShowAppealHistory(p => !p)}
            style={{
              background: 'transparent',
              border: '1px solid #e2e8f0',
              borderRadius: '10px',
              padding: '0.6rem 1rem',
              cursor: 'pointer',
              color: '#475569',
              fontWeight: 600,
              fontSize: '0.9rem',
            }}
          >
            <span><i className="bi bi-clock-history me-2"></i>申诉历史 ({contentAppeals.length})</span>
            <i className={`bi ${showAppealHistory ? 'bi-chevron-up' : 'bi-chevron-down'}`}></i>
          </button>
          {showAppealHistory && (
            <div className="d-flex flex-column gap-3">
              {contentAppeals.map((appeal) => {
                const statusColors = {
                  pending:  { bg: '#eff6ff', border: '#3b82f6', badge: 'bg-primary', label: '审核中' },
                  approved: { bg: '#f0fdf4', border: '#22c55e', badge: 'bg-success', label: '已通过' },
                  rejected: { bg: '#fff1f2', border: '#f43f5e', badge: 'bg-danger',  label: '未通过' },
                };
                const sc = statusColors[appeal.status] || statusColors.pending;
                return (
                  <div
                    key={appeal.id}
                    style={{ background: sc.bg, border: `1px solid ${sc.border}`, borderRadius: '10px', padding: '0.9rem 1rem' }}
                  >
                    <div className="d-flex justify-content-between align-items-center mb-2">
                      <span className="small text-muted">
                        {new Date(appeal.created_at).toLocaleString()}
                      </span>
                      <span className={`badge ${sc.badge}`}>{sc.label}</span>
                    </div>
                    <div style={{ fontSize: '0.88rem', marginBottom: '0.4rem' }}>
                      <strong>申诉理由：</strong>{appeal.appeal_reason}
                    </div>
                    {appeal.admin_reply && (
                      <div style={{ fontSize: '0.88rem', color: '#475569' }}>
                        <strong>管理员回复：</strong>{appeal.admin_reply}
                      </div>
                    )}
                    {appeal.snapshot && (
                      <details style={{ marginTop: '0.6rem' }}>
                        <summary style={{ fontSize: '0.82rem', color: '#64748b', cursor: 'pointer' }}>
                          提交时内容快照
                        </summary>
                        <pre style={{ fontSize: '0.78rem', background: '#f8fafc', borderRadius: 6, padding: '0.5rem', marginTop: '0.4rem', overflow: 'auto', maxHeight: 200 }}>
                          {JSON.stringify(appeal.snapshot, null, 2)}
                        </pre>
                      </details>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      <ContentReportModal
        show={showProblemReport}
        onClose={() => setShowProblemReport(false)}
        targetType={type}
        targetId={entity?.id}
        targetName={entity?.name}
      />
      <ShareCharacterDialog
        show={showShareCharacter}
        onClose={() => setShowShareCharacter(false)}
        entity={entity}
        type={type}
        id={entity?.id ?? id}
      />
      <ConfirmModal
        show={showForkAdvancedConfirm}
        title="二次创作长设定角色"
        message="该角色包含长设定和进阶配置，这些内容仅限 Pro 用户使用，不会被复制到您的版本。是否继续？"
        confirmText={t('common.confirm', '继续')}
        cancelText={t('common.cancel', '取消')}
        onConfirm={() => { setShowForkAdvancedConfirm(false); doForkNavigate(); }}
        onCancel={() => setShowForkAdvancedConfirm(false)}
      />
    </PageWrapper>
  );
}
