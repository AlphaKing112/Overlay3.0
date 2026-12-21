'use client';

import React from 'react';

export function AdminHeaderPill({
  active,
  label,
}: {
  active?: boolean;
  label: string;
}) {
  return (
    <span className={`ltw-header-pill ${active ? 'active' : ''}`}>
      {label}
    </span>
  );
}

export function AdminSubcard({
  title,
  badge,
  actions,
  highlight = false,
  children,
}: {
  title?: React.ReactNode;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  highlight?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={`ltw-subcard ${highlight ? 'master-on' : ''}`}>
      {title && (
        <div className="ltw-subcard-header">
          <h4 className="ltw-subcard-title">{title}</h4>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {badge !== undefined && badge !== null && badge !== '' && (
              <span className="ltw-subcard-badge">{badge}</span>
            )}
            {actions}
          </div>
        </div>
      )}
      {children}
    </div>
  );
}

export function ToggleSwitchRow({
  title,
  description,
  checked,
  onChange,
  disabled = false,
  plain = false,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  plain?: boolean;
}) {
  return (
    <div
      className="settings-toggle-row"
      style={{
        ...(plain ? { background: 'transparent', border: 'none', padding: 0 } : {}),
        ...(disabled ? { opacity: 0.55 } : {}),
      }}
    >
      <div className="ltw-row-info">
        <div className="ltw-row-title">{title}</div>
        {description && <div className="ltw-row-desc">{description}</div>}
      </div>
      <label className="toggle-switch">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="slider"></span>
      </label>
    </div>
  );
}

export function ScaleSliderBox({
  title = '🔍 Overlay Scale',
  description,
  value,
  min = 0.5,
  max = 2.0,
  step = 0.05,
  defaultValue = 1.0,
  suffix = '%',
  multiplier = 100,
  decimals = 0,
  minLabel,
  midLabel,
  maxLabel,
  onChange,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  defaultValue?: number;
  suffix?: string;
  multiplier?: number;
  decimals?: number;
  minLabel?: string;
  midLabel?: string;
  maxLabel?: string;
  onChange: (value: number) => void;
}) {
  const formattedVal = decimals > 0
    ? (value * multiplier).toFixed(decimals)
    : String(Math.round(value * multiplier));
  const formattedDefault = decimals > 0
    ? (defaultValue * multiplier).toFixed(decimals)
    : String(Math.round(defaultValue * multiplier));
  const isDefault = Math.abs(value - defaultValue) < 0.001;

  return (
    <div className="ltw-scale-box">
      <div className="ltw-scale-header">
        <div>
          <div className="ltw-row-title">{title}</div>
          {description && <div className="ltw-row-desc">{description}</div>}
        </div>
        <div className="ltw-scale-actions">
          {!isDefault && (
            <button
              type="button"
              className="ltw-scale-reset"
              onClick={() => onChange(defaultValue)}
            >
              Reset {formattedDefault}{suffix}
            </button>
          )}
          <span className="ltw-scale-value">
            {formattedVal}{suffix}
          </span>
        </div>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="range-input"
        style={{ width: '100%' }}
      />
      {(minLabel || midLabel || maxLabel) && (
        <div className="ltw-scale-labels">
          <span>{minLabel ?? ''}</span>
          <span>{midLabel ?? ''}</span>
          <span>{maxLabel ?? ''}</span>
        </div>
      )}
    </div>
  );
}

export function PositionDPadBox({
  label = '📐 Position Nudge',
  x,
  y,
  step = 10,
  yUpSign = -1,
  onChange,
  onReset,
}: {
  label?: string;
  x: number;
  y: number;
  step?: number;
  /** +1 when pressing ▲ increases Y (e.g. bottom-anchored transforms), -1 when ▲ decreases Y */
  yUpSign?: 1 | -1;
  onChange: (nextX: number, nextY: number) => void;
  onReset: () => void;
}) {
  return (
    <div className="ltw-dpad-box">
      <div className="ltw-dpad-header">
        <span className="ltw-row-title" style={{ fontSize: '0.86rem' }}>{label}</span>
        <span className="ltw-subcard-badge">{x}, {y} px</span>
      </div>
      <div className="ltw-dpad-grid">
        <button
          type="button"
          className="ltw-dpad-btn"
          aria-label="Move up"
          onClick={() => onChange(x, y + yUpSign * step)}
        >
          ▲
        </button>
        <div className="ltw-dpad-row">
          <button
            type="button"
            className="ltw-dpad-btn"
            aria-label="Move left"
            onClick={() => onChange(x - step, y)}
          >
            ◀
          </button>
          <button
            type="button"
            className="ltw-dpad-reset"
            onClick={onReset}
          >
            Reset
          </button>
          <button
            type="button"
            className="ltw-dpad-btn"
            aria-label="Move right"
            onClick={() => onChange(x + step, y)}
          >
            ▶
          </button>
        </div>
        <button
          type="button"
          className="ltw-dpad-btn"
          aria-label="Move down"
          onClick={() => onChange(x, y - yUpSign * step)}
        >
          ▼
        </button>
      </div>
    </div>
  );
}
