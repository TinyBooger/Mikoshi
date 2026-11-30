import React from 'react';
import {
  defaultSliderPosition,
  formatParamValue,
  isGenerationParamSet,
} from '../utils/generationParams';

/**
 * One advanced generation-parameter slider.
 *
 * `value === null` means "follow the model default": nothing is sent to the
 * provider. The slider then parks its thumb at the middle of the range with a
 * dimmed track so it is visibly unconfigured, and dragging it turns the
 * override back on — the control stays usable without pretending to know the
 * model's own default value. Clearing every override is a single button owned
 * by the surrounding panel, not one per parameter.
 */
export default function GenerationParamSlider({
  label,
  hint,
  min,
  max,
  step,
  value,
  onChange,
  className,
  labelClassName,
  labelStyle,
  inputClassName,
}) {
  const isSet = isGenerationParamSet(value);
  return (
    <div className={className}>
      <label className={labelClassName} style={labelStyle}>
        {label}: {formatParamValue(value)}
        {hint}
      </label>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        className={inputClassName}
        value={isSet ? value : defaultSliderPosition(min, max)}
        aria-label={`${label}：${formatParamValue(value)}`}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ width: '100%', opacity: isSet ? 1 : 0.5 }}
      />
    </div>
  );
}
