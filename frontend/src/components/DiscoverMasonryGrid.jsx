import React, { useEffect, useRef, useState } from 'react';

export default function DiscoverMasonryGrid({ children, ariaHidden = false }) {
  const containerRef = useRef(null);
  const [layout, setLayout] = useState({ width: 0, columnWidth: 220, gap: 16 });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    const updateLayout = () => {
      const styles = window.getComputedStyle(container);
      const width = container.clientWidth;
      const columnWidth = Number.parseFloat(styles.getPropertyValue('--browse-column-width')) || 220;
      const gap = Number.parseFloat(styles.getPropertyValue('--browse-column-gap')) || 16;
      setLayout((current) => (
        current.width === width &&
        current.columnWidth === columnWidth &&
        current.gap === gap
          ? current
          : { width, columnWidth, gap }
      ));
    };

    const observer = new ResizeObserver(updateLayout);
    observer.observe(container);
    window.addEventListener('resize', updateLayout);
    updateLayout();

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateLayout);
    };
  }, []);

  const columnCount = Math.max(
    1,
    Math.floor((layout.width + layout.gap) / (layout.columnWidth + layout.gap))
  );
  const columns = Array.from({ length: columnCount }, () => []);
  React.Children.toArray(children).forEach((child, index) => {
    columns[index % columnCount].push(child);
  });

  return (
    <div
      ref={containerRef}
      className="browse-masonry"
      aria-hidden={ariaHidden}
      style={{
        display: 'grid',
        gridTemplateColumns: `repeat(${columnCount}, minmax(0, 1fr))`,
        gap: layout.gap,
      }}
    >
      {columns.map((column, index) => (
        <div key={index} style={{ display: 'flex', flexDirection: 'column', gap: layout.gap }}>
          {column}
        </div>
      ))}
    </div>
  );
}
