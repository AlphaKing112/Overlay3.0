import type { WeatherAlertItem, WeatherData } from '@/utils/api-utils';

export type WeatherWarningSeverity = 'extreme' | 'severe' | 'moderate';

export interface OverlayWeatherWarning {
  id: string;
  label: string;
  icon: string;
  severity: WeatherWarningSeverity;
  color: string;
  bgColor: string;
  borderColor: string;
  detail?: string;
  isOfficial?: boolean;
}

interface WarningPalette {
  color: string;
  bgColor: string;
  borderColor: string;
}

const WARNING_PALETTES = {
  tornado: {
    color: '#e9d5ff',
    bgColor: 'rgba(107, 33, 168, 0.72)',
    borderColor: 'rgba(192, 132, 252, 0.85)',
  },
  crimson: {
    color: '#fecaca',
    bgColor: 'rgba(153, 27, 27, 0.74)',
    borderColor: 'rgba(248, 113, 113, 0.85)',
  },
  amber: {
    color: '#fef08a',
    bgColor: 'rgba(133, 77, 14, 0.74)',
    borderColor: 'rgba(250, 204, 21, 0.82)',
  },
  orange: {
    color: '#fed7aa',
    bgColor: 'rgba(154, 52, 18, 0.72)',
    borderColor: 'rgba(251, 146, 60, 0.8)',
  },
  blue: {
    color: '#bfdbfe',
    bgColor: 'rgba(30, 64, 175, 0.74)',
    borderColor: 'rgba(96, 165, 250, 0.82)',
  },
  ice: {
    color: '#e0f2fe',
    bgColor: 'rgba(14, 116, 144, 0.74)',
    borderColor: 'rgba(125, 211, 252, 0.82)',
  },
  fog: {
    color: '#e2e8f0',
    bgColor: 'rgba(51, 65, 85, 0.78)',
    borderColor: 'rgba(148, 163, 184, 0.72)',
  },
} satisfies Record<string, WarningPalette>;

type PaletteKey = keyof typeof WARNING_PALETTES;

const SEVERITY_RANK: Record<WeatherWarningSeverity, number> = {
  extreme: 3,
  severe: 2,
  moderate: 1,
};

function createWarning(
  id: string,
  label: string,
  icon: string,
  severity: WeatherWarningSeverity,
  palette: PaletteKey,
  detail?: string,
  isOfficial?: boolean
): OverlayWeatherWarning {
  const colors = WARNING_PALETTES[palette];
  return {
    id,
    label,
    icon,
    severity,
    ...colors,
    ...(detail ? { detail } : {}),
    ...(isOfficial ? { isOfficial: true } : {}),
  };
}

function classifyNwsEvent(event: string): { icon: string; palette: PaletteKey; fallbackSeverity: WeatherWarningSeverity } {
  const lower = event.toLowerCase();
  if (lower.includes('tornado')) return { icon: '🌪️', palette: 'tornado', fallbackSeverity: 'extreme' };
  if (lower.includes('hurricane') || lower.includes('typhoon')) return { icon: '🌀', palette: 'crimson', fallbackSeverity: 'extreme' };
  if (lower.includes('thunderstorm') || lower.includes('lightning')) return { icon: '⛈️', palette: 'amber', fallbackSeverity: 'severe' };
  if (lower.includes('flood')) return { icon: '🌊', palette: 'blue', fallbackSeverity: 'severe' };
  if (lower.includes('blizzard') || lower.includes('winter storm')) return { icon: '❄️', palette: 'ice', fallbackSeverity: 'extreme' };
  if (lower.includes('ice') || lower.includes('freez') || lower.includes('frost') || lower.includes('chill') || lower.includes('cold')) {
    return { icon: '🧊', palette: 'ice', fallbackSeverity: 'moderate' };
  }
  if (lower.includes('snow') || lower.includes('sleet')) return { icon: '❄️', palette: 'ice', fallbackSeverity: 'severe' };
  if (lower.includes('heat') || lower.includes('fire') || lower.includes('red flag')) {
    return { icon: '🔥', palette: lower.includes('excessive') || lower.includes('extreme') ? 'crimson' : 'orange', fallbackSeverity: 'severe' };
  }
  if (lower.includes('wind') || lower.includes('gale') || lower.includes('squall') || lower.includes('tropical')) {
    return { icon: '💨', palette: 'orange', fallbackSeverity: 'severe' };
  }
  if (lower.includes('fog') || lower.includes('smoke') || lower.includes('ash') || lower.includes('dust') || lower.includes('air quality')) {
    return { icon: '🌫️', palette: 'fog', fallbackSeverity: 'moderate' };
  }
  return { icon: '⚠️', palette: 'amber', fallbackSeverity: 'moderate' };
}

function mapAlertSeverity(raw: WeatherAlertItem['severity'], fallback: WeatherWarningSeverity): WeatherWarningSeverity {
  if (raw === 'extreme') return 'extreme';
  if (raw === 'severe') return 'severe';
  if (raw === 'moderate') return 'moderate';
  return fallback;
}

export interface BuildWeatherWarningsOptions {
  sensitivity?: 'all' | 'severe';
  temperatureUnit?: 'both' | 'F';
  preview?: boolean;
}

/**
 * Combines official US NWS active alerts with real-time OpenWeather condition,
 * wind/gust, visibility, and extreme temperature thresholds into styled badges.
 */
export function buildWeatherWarnings(
  weather: WeatherData | null | undefined,
  options: BuildWeatherWarningsOptions = {}
): OverlayWeatherWarning[] {
  const { sensitivity = 'all', temperatureUnit = 'both', preview = false } = options;

  if (preview) {
    const sampleTemp = temperatureUnit === 'F' ? '96°F' : '36°C (96°F)';
    return [
      createWarning('preview-storm', 'SEVERE THUNDERSTORM', '⛈️', 'severe', 'amber', 'PREVIEW'),
      createWarning('preview-heat', 'HEAT ADVISORY', '🔥', 'moderate', 'orange', `${sampleTemp} • PREVIEW`),
    ].slice(0, 2);
  }

  if (!weather) {
    return [];
  }

  const warnings: OverlayWeatherWarning[] = [];
  const hasKeyword = (pattern: RegExp) => warnings.some((w) => pattern.test(w.label.toLowerCase()));

  // 1. Official NWS active alerts (when available)
  if (Array.isArray(weather.alerts)) {
    for (const alert of weather.alerts) {
      if (!alert?.event) continue;
      const { icon, palette, fallbackSeverity } = classifyNwsEvent(alert.event);
      const sev = mapAlertSeverity(alert.severity, fallbackSeverity);
      warnings.push(
        createWarning(
          `nws-${alert.event.toLowerCase().replace(/\s+/g, '-')}`,
          alert.event.toUpperCase(),
          icon,
          sev,
          palette,
          alert.detail || 'NWS',
          true
        )
      );
    }
  }

  // 2. OpenWeatherMap severe condition IDs
  const id = weather.id;
  if (id !== undefined) {
    if (id === 781 && !hasKeyword(/tornado/)) {
      warnings.push(createWarning('cond-tornado', 'TORNADO WARNING', '🌪️', 'extreme', 'tornado'));
    } else if (id === 762 && !hasKeyword(/ash/)) {
      warnings.push(createWarning('cond-ash', 'VOLCANIC ASH WARNING', '🌋', 'extreme', 'crimson'));
    } else if ((id === 212 || id === 221) && !hasKeyword(/thunderstorm|lightning/)) {
      warnings.push(createWarning('cond-sev-tstorm', 'SEVERE THUNDERSTORM', '⛈️', 'extreme', 'amber'));
    } else if (id >= 200 && id <= 232 && !hasKeyword(/thunderstorm|lightning/)) {
      warnings.push(createWarning('cond-tstorm', 'THUNDERSTORM WARNING', '⚡', 'severe', 'amber'));
    } else if (id === 511 && !hasKeyword(/freezing|ice/)) {
      warnings.push(createWarning('cond-freezing-rain', 'FREEZING RAIN WARNING', '🧊', 'extreme', 'ice'));
    } else if ((id === 502 || id === 503 || id === 504 || id === 522 || id === 531) && !hasKeyword(/rain|flood/)) {
      warnings.push(createWarning('cond-heavy-rain', 'HEAVY RAIN WARNING', '🌧️', 'severe', 'blue'));
    } else if ((id === 602 || id === 622) && !hasKeyword(/snow|blizzard|winter/)) {
      warnings.push(createWarning('cond-heavy-snow', 'HEAVY SNOW WARNING', '❄️', 'extreme', 'ice'));
    } else if (id >= 611 && id <= 616 && !hasKeyword(/sleet|ice|snow|winter/)) {
      warnings.push(createWarning('cond-sleet', 'SLEET / WINTRY MIX', '🌨️', 'severe', 'ice'));
    } else if (id === 771 && !hasKeyword(/squall|wind/)) {
      warnings.push(createWarning('cond-squall', 'SQUALL WARNING', '💨', 'severe', 'amber'));
    } else if (id === 711 && !hasKeyword(/smoke/)) {
      warnings.push(createWarning('cond-smoke', 'SMOKE WARNING', '🌫️', 'severe', 'fog'));
    } else if ((id === 731 || id === 751 || id === 761) && !hasKeyword(/dust|sand/)) {
      warnings.push(createWarning('cond-dust', 'DUST / SANDSTORM', '🏜️', 'moderate', 'orange'));
    } else if ((id === 741 || (weather.visibilityM !== undefined && weather.visibilityM <= 400)) && !hasKeyword(/fog/)) {
      const visDetail =
        weather.visibilityM !== undefined && weather.visibilityM <= 400
          ? temperatureUnit === 'F'
            ? '<0.25 MI VIS'
            : `${Math.max(50, Math.round(weather.visibilityM))}M VIS`
          : undefined;
      warnings.push(createWarning('cond-fog', 'DENSE FOG', '🌫️', 'moderate', 'fog', visDetail));
    }
  }

  // 3. Wind & gust hazards (independent so thunderstorm + high wind can both be surfaced cleanly)
  if (!hasKeyword(/tornado|squall|wind|gale|hurricane/)) {
    const speedMph = typeof weather.windSpeedMs === 'number' ? Math.round(weather.windSpeedMs * 2.23694) : 0;
    const gustMph = typeof weather.windGustMs === 'number' ? Math.round(weather.windGustMs * 2.23694) : 0;
    const peakMph = Math.max(speedMph, gustMph);

    if (peakMph >= 50 || speedMph >= 39) {
      warnings.push(createWarning('wind-damaging', 'DAMAGING WINDS', '💨', 'extreme', 'crimson', `${peakMph} MPH`));
    } else if (peakMph >= 35 || speedMph >= 25) {
      warnings.push(createWarning('wind-high', 'HIGH WIND', '💨', 'severe', 'orange', `${peakMph} MPH`));
    }
  }

  // 4. Extreme temperature hazards (using feelsLike when available)
  if (!hasKeyword(/heat|freeze|frost|chill|cold/)) {
    const effectiveTempC = weather.feelsLike ?? weather.temp;
    const effectiveTempF = Math.round((effectiveTempC * 9) / 5 + 32);
    const feelsDifferent = weather.feelsLike !== undefined && weather.feelsLike !== weather.temp;
    const feelsDetail = feelsDifferent
      ? temperatureUnit === 'F'
        ? `FEELS ${effectiveTempF}°F`
        : `FEELS ${effectiveTempC}°C`
      : undefined;

    if (effectiveTempF >= 105) {
      warnings.push(createWarning('temp-extreme-heat', 'EXTREME HEAT', '🔥', 'extreme', 'crimson', feelsDetail));
    } else if (effectiveTempF >= 90) {
      warnings.push(createWarning('temp-heat', 'HEAT ADVISORY', '🌡️', 'moderate', 'orange', feelsDetail));
    } else if (effectiveTempF <= 10) {
      warnings.push(createWarning('temp-extreme-cold', 'EXTREME COLD', '🥶', 'extreme', 'ice', feelsDetail));
    } else if (effectiveTempF <= 32) {
      warnings.push(createWarning('temp-freeze', 'FREEZE WARNING', '🧊', 'moderate', 'ice', feelsDetail));
    }
  }

  const filtered =
    sensitivity === 'severe'
      ? warnings.filter((w) => w.severity === 'extreme' || w.severity === 'severe')
      : warnings;

  return filtered
    .sort((a, b) => {
      const rankDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
      if (rankDiff !== 0) return rankDiff;
      return (b.isOfficial ? 1 : 0) - (a.isOfficial ? 1 : 0);
    })
    .slice(0, 2);
}
