import React, { useContext, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { AuthContext } from '../components/AuthProvider';
import DiscoverMasonryCard from '../components/DiscoverMasonryCard';
import DiscoverMasonryGrid from '../components/DiscoverMasonryGrid';
import FloatingLoginReminder from '../components/FloatingLoginReminder';
import PageWrapper from '../components/PageWrapper';
import defaultAvatar from '../assets/images/default-avatar.png';
import { useFollowingCreators, useFollowingFeed } from '../hooks/useBrowseFeed';
import '../styles/Browse.css';

export default function FollowingPage() {
  const { sessionToken } = useContext(AuthContext);
  const navigate = useNavigate();
  const [selectedCreatorId, setSelectedCreatorId] = useState('');
  const loadMoreRef = useRef(null);
  const creators = useFollowingCreators({ token: sessionToken });
  const feed = useFollowingFeed({ token: sessionToken, creatorId: selectedCreatorId });

  useEffect(() => {
    if (feed.isLoading || feed.isLoadingMore || !feed.hasMore || !loadMoreRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) feed.loadMore();
      },
      { rootMargin: '200px 0px' }
    );
    observer.observe(loadMoreRef.current);
    return () => observer.disconnect();
  }, [feed.isLoading, feed.isLoadingMore, feed.hasMore]);

  return (
    <PageWrapper>
      <FloatingLoginReminder />
      <section style={{ width: '100%', padding: '1.5rem 1rem' }}>
        <h1 style={{ color: '#3d3557', fontSize: '1.4rem', fontWeight: 800, marginBottom: '1.25rem' }}>
          关注
        </h1>
        <div style={{ marginBottom: '1.25rem' }}>
          <h2 style={{ color: '#736B92', fontSize: '0.9rem', fontWeight: 700, marginBottom: '0.75rem' }}>
            最近更新的创作者
          </h2>
          {creators.isError ? (
            <div className="alert alert-danger py-2" role="alert">
              关注列表加载失败，请刷新重试
            </div>
          ) : creators.isLoading ? (
            <div className="text-muted" role="status">加载中...</div>
          ) : (
            <div
              role="group"
              aria-label="最近更新的创作者"
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '1rem',
                overflowX: 'auto',
                padding: '0.25rem 0.1rem 0.6rem',
                scrollbarWidth: 'thin',
              }}
            >
              <button
                type="button"
                onClick={() => setSelectedCreatorId('')}
                aria-pressed={!selectedCreatorId}
                style={creatorSelectorButtonStyle(!selectedCreatorId)}
              >
                <span style={creatorAvatarStyle(!selectedCreatorId)}>
                  <i className="bi bi-people-fill" aria-hidden="true" />
                </span>
                <span style={creatorNameStyle}>全部</span>
              </button>
              {creators.items.map((creator) => {
                const isSelected = String(creator.id) === selectedCreatorId;
                const avatarUrl = creator.profile_pic
                  ? `${window.API_BASE_URL.replace(/\/$/, '')}/${String(creator.profile_pic).replace(/^\//, '')}`
                  : defaultAvatar;
                return (
                  <button
                    key={creator.id}
                    type="button"
                    onClick={() => setSelectedCreatorId(String(creator.id))}
                    aria-label={creator.name}
                    aria-pressed={isSelected}
                    title={creator.name}
                    style={creatorSelectorButtonStyle(isSelected)}
                  >
                    <img
                      src={avatarUrl}
                      alt=""
                      style={creatorAvatarStyle(isSelected)}
                    />
                    <span style={creatorNameStyle}>{creator.name}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
        {feed.isLoading ? (
          <div className="text-center my-5">
            <div className="spinner-border text-primary" role="status">
              <span className="visually-hidden">加载中...</span>
            </div>
          </div>
        ) : feed.isError ? (
          <div className="alert alert-danger" role="alert">
            关注内容加载失败，请刷新重试
          </div>
        ) : feed.items.length === 0 ? (
          <div className="text-center my-5">
            <div style={{
              background: 'linear-gradient(135deg, rgba(115,107,146,0.05) 0%, rgba(155,143,184,0.08) 100%)',
              borderRadius: 16,
              border: '1px solid rgba(115,107,146,0.15)',
              padding: '2rem',
              maxWidth: 480,
              margin: '0 auto',
            }}>
              <div style={{ fontSize: '2.5rem', marginBottom: '0.75rem' }}>👥</div>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: '#736B92', marginBottom: '0.5rem' }}>
                {selectedCreatorId
                  ? '该创作者暂无公开作品'
                  : '还没有关注的创作者'}
              </h2>
              <p style={{ color: '#888', fontSize: '0.92rem', lineHeight: 1.6, margin: '0 0 1rem' }}>
                {selectedCreatorId
                  ? '该创作者发布新作品后，会显示在这里。'
                  : '去发现页关注创作者，他们的最新作品会在这里显示'}
              </p>
              <button
                type="button"
                onClick={() => navigate('/')}
                style={{
                  border: 'none',
                  borderRadius: 999,
                  padding: '0.55rem 1rem',
                  color: '#fff',
                  background: '#736B92',
                  fontWeight: 600,
                }}
              >
                发现
              </button>
            </div>
          </div>
        ) : (
          <DiscoverMasonryGrid>
            {feed.items.map((entity) => (
              <div key={`${entity.type}-${entity.id}`} className="browse-entity-card">
                <DiscoverMasonryCard type={entity.type} entity={entity} />
              </div>
            ))}
          </DiscoverMasonryGrid>
        )}
        {feed.isLoadingMore && (
          <div className="text-center my-4">
            <div className="spinner-border text-primary" role="status">
              <span className="visually-hidden">加载中...</span>
            </div>
          </div>
        )}
        {feed.hasMore && !feed.isLoading && <div ref={loadMoreRef} style={{ height: 1, width: '100%' }} />}
      </section>
    </PageWrapper>
  );
}

function creatorSelectorButtonStyle(isSelected) {
  return {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: '0.35rem',
    flex: '0 0 64px',
    padding: 0,
    border: 'none',
    background: 'transparent',
    color: isSelected ? '#5C5178' : '#686477',
    cursor: 'pointer',
    fontWeight: isSelected ? 700 : 500,
  };
}

function creatorAvatarStyle(isSelected) {
  return {
    width: 56,
    height: 56,
    borderRadius: '50%',
    objectFit: 'cover',
    padding: 2,
    border: isSelected ? '2px solid #736B92' : '2px solid #e6e2ed',
    boxShadow: isSelected ? '0 0 0 2px rgba(115, 107, 146, 0.16)' : 'none',
    background: '#fff',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '1.1rem',
  };
}

const creatorNameStyle = {
  maxWidth: 64,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: '0.75rem',
};
