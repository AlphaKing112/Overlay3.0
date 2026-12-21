"use client";

import React from 'react';

export interface AdminNavCategory {
  id: string;
  label: string;
  icon: string;
}

export interface AdminNavSection {
  id: string;
  title: string;
  icon: string;
  category: string;
  keywords?: string;
  isActive?: boolean;
  badgeText?: string;
}

export interface CollapsibleSectionProps {
  id: string;
  title: string;
  icon?: string;
  badge?: React.ReactNode;
  headerRight?: React.ReactNode;
  isCollapsed: boolean;
  onToggle: () => void;
  hidden?: boolean;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

/** Unified collapsible section card shared across Admin Dashboard and Settings Config. */
export function CollapsibleSection({
  id,
  title,
  icon,
  badge,
  headerRight,
  isCollapsed,
  onToggle,
  hidden = false,
  style,
  children,
}: CollapsibleSectionProps) {
  if (hidden) return null;
  return (
    <section
      id={`section-${id}`}
      className={`settings-section ${isCollapsed ? 'collapsed' : ''}`}
      style={style}
    >
      <div
        className="section-header clickable-header"
        onClick={onToggle}
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '10px',
          flexWrap: 'wrap',
          cursor: 'pointer',
          userSelect: 'none',
          marginBottom: isCollapsed ? 0 : '1.25rem',
          paddingBottom: isCollapsed ? 0 : '0.875rem',
          borderBottom: isCollapsed ? 'none' : '1px solid rgba(255, 255, 255, 0.1)',
        }}
      >
        <div className="section-header-title-row">
          {icon && <span style={{ fontSize: '1.2em' }}>{icon}</span>}
          <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {title}
          </h2>
          {badge}
          <span
            style={{
              fontSize: '0.75em',
              opacity: 0.6,
              transform: isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)',
              transition: 'transform 0.2s ease',
              display: 'inline-block',
            }}
          >
            ▼
          </span>
        </div>
        {headerRight && (
          <div onClick={(e) => e.stopPropagation()} style={{ flexShrink: 0 }}>
            {headerRight}
          </div>
        )}
      </div>
      {!isCollapsed && children}
    </section>
  );
}

interface AdminShellProps {
  categories: AdminNavCategory[];
  sections: AdminNavSection[];
  activeCategory: string;
  onSelectCategory: (categoryId: string) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  showActiveOnly?: boolean;
  onToggleActiveOnly?: () => void;
  supportsActiveFilter?: boolean;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onJumpToSection: (sectionId: string) => void;
  overviewBanner?: React.ReactNode;
  emptyState?: React.ReactNode;
  visibleCount: number;
  children: React.ReactNode;
}

/** Responsive 2-column workspace (sticky desktop sidebar + mobile horizontal category pills + search). */
export function AdminShell({
  categories,
  sections,
  activeCategory,
  onSelectCategory,
  searchQuery,
  onSearchChange,
  showActiveOnly = false,
  onToggleActiveOnly,
  supportsActiveFilter = false,
  onExpandAll,
  onCollapseAll,
  onJumpToSection,
  overviewBanner,
  emptyState,
  visibleCount,
  children,
}: AdminShellProps) {
  return (
    <div className="admin-shell">
      {/* Desktop Sticky Sidebar */}
      <aside className="admin-sidebar" aria-label="Section navigation">
        <div className="admin-search-wrap">
          <span className="admin-search-icon">🔍</span>
          <input
            type="text"
            className="admin-search-input"
            placeholder="Find setting or section..."
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="admin-search-clear"
              onClick={() => onSearchChange('')}
              aria-label="Clear search"
            >
              ✕
            </button>
          )}
        </div>

        <div className="admin-sidebar-tools">
          {supportsActiveFilter && onToggleActiveOnly && (
            <button
              type="button"
              className={`admin-tool-chip ${showActiveOnly ? 'active' : ''}`}
              onClick={onToggleActiveOnly}
              title="Show only active overlay modules"
            >
              {showActiveOnly ? '🟢 Active Only' : '⚪ Active Filter'}
            </button>
          )}
          <button type="button" className="admin-tool-chip" onClick={onExpandAll}>
            Expand All
          </button>
          <button type="button" className="admin-tool-chip" onClick={onCollapseAll}>
            Collapse All
          </button>
        </div>

        <div>
          <div className="admin-sidebar-group-title">Categories</div>
          <div className="admin-nav-list">
            {categories.map((cat) => {
              const count =
                cat.id === 'all'
                  ? sections.length
                  : sections.filter((s) => s.category === cat.id).length;
              return (
                <button
                  key={cat.id}
                  type="button"
                  className={`admin-nav-btn ${activeCategory === cat.id ? 'selected' : ''}`}
                  onClick={() => onSelectCategory(cat.id)}
                >
                  <span className="admin-nav-left">
                    <span>{cat.icon}</span>
                    <span className="admin-nav-label">{cat.label}</span>
                  </span>
                  <span style={{ fontSize: '0.72rem', opacity: 0.6 }}>{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div className="admin-sidebar-group-title">Jump To Section</div>
          <div className="admin-nav-list">
            {sections
              .filter((s) => activeCategory === 'all' || s.category === activeCategory)
              .map((sec) => (
                <button
                  key={sec.id}
                  type="button"
                  className="admin-nav-btn"
                  onClick={() => onJumpToSection(sec.id)}
                >
                  <span className="admin-nav-left">
                    <span>{sec.icon}</span>
                    <span className="admin-nav-label">{sec.title}</span>
                  </span>
                  {sec.isActive !== undefined ? (
                    <span
                      className={`admin-status-dot ${sec.isActive ? 'on' : ''}`}
                      title={sec.isActive ? 'Enabled on overlay' : 'Hidden'}
                    />
                  ) : sec.badgeText ? (
                    <span style={{ fontSize: '0.68rem', opacity: 0.65 }}>{sec.badgeText}</span>
                  ) : null}
                </button>
              ))}
          </div>
        </div>
      </aside>

      {/* Main Content Column */}
      <div className="admin-main-col">
        {/* Mobile & Tablet Filter Bar */}
        <div className="admin-mobile-bar">
          <div className="admin-search-wrap">
            <span className="admin-search-icon">🔍</span>
            <input
              type="text"
              className="admin-search-input"
              placeholder="Search sections..."
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="admin-search-clear"
                onClick={() => onSearchChange('')}
                aria-label="Clear search"
              >
                ✕
              </button>
            )}
          </div>

          <div className="admin-category-pills">
            {categories.map((cat) => (
              <button
                key={cat.id}
                type="button"
                className={`admin-cat-pill ${activeCategory === cat.id ? 'active' : ''}`}
                onClick={() => onSelectCategory(cat.id)}
              >
                {cat.icon} {cat.label}
              </button>
            ))}
          </div>

          <div className="admin-sidebar-tools">
            {supportsActiveFilter && onToggleActiveOnly && (
              <button
                type="button"
                className={`admin-tool-chip ${showActiveOnly ? 'active' : ''}`}
                onClick={onToggleActiveOnly}
              >
                {showActiveOnly ? '🟢 Active Only' : '⚪ Show Active Only'}
              </button>
            )}
            <button type="button" className="admin-tool-chip" onClick={onExpandAll}>
              Expand All
            </button>
            <button type="button" className="admin-tool-chip" onClick={onCollapseAll}>
              Collapse All
            </button>
          </div>
        </div>

        {overviewBanner}

        {visibleCount === 0 && emptyState ? emptyState : children}
      </div>
    </div>
  );
}
