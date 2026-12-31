// Settings validation utility to prevent malicious entries

import { OverlaySettings, DEFAULT_OVERLAY_SETTINGS, SETTINGS_CONFIG, TodoItem, UrlItem, CommandConfigItem } from '@/types/settings';
import { isValidUrlResolution, isSafeCustomUrl, clampUrlScale, clampUrlOffset } from '@/utils/url-utils';
import { normalizeYoutubeTitleReplacements } from '@/lib/youtube-title-transform';

export const VALID_SETTINGS_KEYS = new Set<string>([
  ...Object.keys(DEFAULT_OVERLAY_SETTINGS),
  ...Object.keys(SETTINGS_CONFIG),
  'todos',
  'urls',
  'donationGoals',
  'shoutout',
  'obsStreamCommandSignal',
  'obsSceneSwitchSignal',
  'obsSourceToggleSignal',
  'obsSourceRemoveSignal',
  'noalbsCommandsList',
  'countdownLastAddEvent',
  'youtubeTitleReplacements',
  'settings'
]);

export const DEPRECATED_SETTINGS_KEYS = new Set<string>([
  'enableChatBot',
  'chatBotMessageTemplates',
  'chatBotToken',
  'kickClientId',
  'kickClientSecret',
  'showWeatherOnCommand',
  'showTimeOnCommand'
]);



/**
 * Validates and sanitizes settings object
 * Removes any malicious or unknown properties
 */
export function validateAndSanitizeSettings(input: unknown): OverlaySettings {
  if (!input || typeof input !== 'object') {
    throw new Error('Settings must be an object');
  }

  const settings = input as Record<string, unknown>;
  const cleanSettings: Partial<OverlaySettings> = {};
  const rejectedKeys: string[] = [];

  // Validate specific string fields
  const stringFields = ['theme', 'timeFormat', 'locationDisplay', 'fontFamily', 'todoTheme', 'donoTheme', 'donoStyle', 'socialTheme', 'globalFont', 'globalTheme', 'donoGoalText', 'distanceUnit', 'distanceTitle', 'distanceIcon', 'distanceColor', 'distanceStyle', 'distanceMode', 'destinationName'];
  stringFields.forEach(field => {
    if (settings[field as keyof OverlaySettings] !== undefined) {
      if (typeof settings[field as keyof OverlaySettings] === 'string') {
        (cleanSettings as any)[field] = settings[field as keyof OverlaySettings];
      }
    }
  });

  // Validate each field according to schema
  for (const [key, expectedType] of Object.entries(SETTINGS_CONFIG)) {
    const value = settings[key];

    if (value !== undefined) {
      if (value === null) {
        (cleanSettings as Record<string, unknown>)[key] = null;
      } else if (expectedType === 'boolean' && typeof value === 'boolean') {
        (cleanSettings as Record<string, unknown>)[key] = value;
      } else if (expectedType === 'string' && typeof value === 'string') {
        (cleanSettings as Record<string, unknown>)[key] = value;
      } else if (expectedType === 'number' && (typeof value === 'number' || !isNaN(Number(value)))) {
        (cleanSettings as Record<string, unknown>)[key] = Number(value);
      } else {
        console.warn(`Invalid type for ${key}: expected ${expectedType}, got ${typeof value}`);
        rejectedKeys.push(key);
      }
    }
  }

  // Validate todos array (special handling)
  if (settings.todos !== undefined) {
    if (Array.isArray(settings.todos)) {
      const validTodos: TodoItem[] = [];
      for (const todo of settings.todos) {
        if (todo && typeof todo === 'object' && 'id' in todo && 'text' in todo && 'completed' in todo) {
          const todoObj = todo as Record<string, unknown>;
          if (typeof todoObj.id === 'string' && typeof todoObj.text === 'string' && typeof todoObj.completed === 'boolean') {
            const validTodo: TodoItem = {
              id: todoObj.id,
              text: String(todoObj.text).slice(0, 200), // Limit text length
              completed: Boolean(todoObj.completed)
            };
            if (todoObj.hidden !== undefined && typeof todoObj.hidden === 'boolean') {
              validTodo.hidden = todoObj.hidden;
            }
            if (todoObj.current !== undefined && typeof todoObj.current === 'number') {
              validTodo.current = todoObj.current;
            }
            if (todoObj.goal !== undefined && typeof todoObj.goal === 'number') {
              validTodo.goal = todoObj.goal;
            }
            if (todoObj.type === 'task' || todoObj.type === 'sub_challenge') {
              validTodo.type = todoObj.type;
            }
            if (typeof todoObj.subGoal === 'number' && todoObj.subGoal >= 1) {
              validTodo.subGoal = Math.round(todoObj.subGoal);
            }
            if (todoObj.subSource === 'challenge' || todoObj.subSource === 'daily' || todoObj.subSource === 'total') {
              validTodo.subSource = todoObj.subSource;
            }
            if (typeof todoObj.subLabel === 'string' && todoObj.subLabel.trim()) {
              validTodo.subLabel = todoObj.subLabel.trim().slice(0, 40);
            }
            if (typeof todoObj.subBaseline === 'number' && !Number.isNaN(todoObj.subBaseline)) {
              validTodo.subBaseline = Math.max(0, Math.round(todoObj.subBaseline));
            }
            validTodos.push(validTodo);
          }
        }
      }
      cleanSettings.todos = validTodos;
    } else {
      console.warn('Invalid type for todos: expected array');
      rejectedKeys.push('todos');
    }
  }

  // Validate urls array
  if (settings.urls !== undefined) {
    if (Array.isArray(settings.urls)) {
      const validUrls: UrlItem[] = [];
      for (const url of settings.urls) {
        if (url && typeof url === 'object' && 'id' in url && 'url' in url && 'label' in url) {
          const urlObj = url as Record<string, unknown>;
          if (typeof urlObj.id === 'string' && typeof urlObj.url === 'string' && typeof urlObj.label === 'string') {
            const safeRawUrl = String(urlObj.url).slice(0, 2000);
            if (!isSafeCustomUrl(safeRawUrl)) continue;
            validUrls.push({
              id: urlObj.id,
              url: safeRawUrl, // Support long StreamElements / widget URLs with tokens
              label: String(urlObj.label).slice(0, 100), // Limit label length
              active: typeof urlObj.active === 'boolean' ? urlObj.active : true,
              type: (urlObj.type === 'embed' || urlObj.type === 'text') ? urlObj.type : 'text',
              resolution: isValidUrlResolution(urlObj.resolution) ? urlObj.resolution : '1080p',
              scale: typeof urlObj.scale === 'number' ? clampUrlScale(urlObj.scale) : 1,
              x: typeof urlObj.x === 'number' ? clampUrlOffset(urlObj.x) : 0,
              y: typeof urlObj.y === 'number' ? clampUrlOffset(urlObj.y) : 0
            });
          }
        }
      }
      cleanSettings.urls = validUrls;
    } else {
      console.warn('Invalid type for urls: expected array');
      rejectedKeys.push('urls');
    }
  }

  // Validate donationGoals array
  if (settings.donationGoals !== undefined) {
    if (Array.isArray(settings.donationGoals)) {
      const validGoals = [];
      for (const g of settings.donationGoals) {
        if (g && typeof g === 'object' && 'id' in g && 'name' in g && 'goal' in g && 'current' in g) {
          const gObj = g as Record<string, unknown>;
          if (typeof gObj.id === 'string' && typeof gObj.name === 'string' && typeof gObj.goal === 'number' && typeof gObj.current === 'number') {
            validGoals.push({
              id: gObj.id,
              name: String(gObj.name).slice(0, 100),
              goal: Math.max(0, gObj.goal),
              current: Math.max(0, gObj.current),
              duration: typeof gObj.duration === 'number' ? Math.min(Math.max(0, gObj.duration), 1440) : 0,
              lastTriggered: typeof gObj.lastTriggered === 'number' ? gObj.lastTriggered : 0,
              hidden: typeof gObj.hidden === 'boolean' ? gObj.hidden : false
            });
          }
        }
      }
      cleanSettings.donationGoals = validGoals;
    } else {
      console.warn('Invalid type for donationGoals: expected array');
      rejectedKeys.push('donationGoals');
    }
  }

  // Validate shoutout object (auto-expire old shoutouts)
  if (settings.shoutout !== undefined) {
    if (settings.shoutout === null) {
      cleanSettings.shoutout = null;
    } else if (typeof settings.shoutout === 'object') {
      const s = settings.shoutout as Record<string, unknown>;
      if (typeof s.username === 'string' && typeof s.displayName === 'string') {
        const triggeredAt = typeof s.triggeredAt === 'number' ? s.triggeredAt : 0;
        const durationSeconds = typeof s.durationSeconds === 'number' ? Math.min(Math.max(5, s.durationSeconds), 120) : 15;
        const isExpired = !triggeredAt || (Date.now() - triggeredAt) > (durationSeconds * 1000);

        if (isExpired || s.active === false) {
          cleanSettings.shoutout = null;
        } else {
          cleanSettings.shoutout = {
            username: String(s.username).slice(0, 100),
            displayName: String(s.displayName).slice(0, 100),
            avatarUrl: typeof s.avatarUrl === 'string' ? String(s.avatarUrl).slice(0, 500) : undefined,
            gameName: typeof s.gameName === 'string' ? String(s.gameName).slice(0, 100) : undefined,
            title: typeof s.title === 'string' ? String(s.title).slice(0, 200) : undefined,
            customText: typeof s.customText === 'string' ? String(s.customText).slice(0, 200) : undefined,
            active: true,
            triggeredAt,
            durationSeconds
          };
        }
      }
    }
  }

  // Validate noalbsCommandsList array
  if (settings.noalbsCommandsList !== undefined) {
    if (Array.isArray(settings.noalbsCommandsList)) {
      const validCmds: CommandConfigItem[] = [];
      for (const cmd of settings.noalbsCommandsList) {
        if (cmd && typeof cmd === 'object' && typeof (cmd as any).id === 'string' && typeof (cmd as any).name === 'string') {
          const c = cmd as Record<string, unknown>;
          const role = (c.role === 'Everyone' || c.role === 'Moderators' || c.role === 'Admins') ? c.role : 'Everyone';
          const defaultRole = (c.defaultRole === 'Everyone' || c.defaultRole === 'Moderators' || c.defaultRole === 'Admins') ? c.defaultRole : role;
          const aliases = Array.isArray(c.aliases) ? c.aliases.filter(a => typeof a === 'string').map(a => String(a).slice(0, 30)) : [];
          validCmds.push({
            id: String(c.id).slice(0, 50),
            name: String(c.name).slice(0, 50),
            description: String(c.description || '').slice(0, 200),
            defaultRole,
            role,
            enabled: Boolean(c.enabled !== false),
            aliases
          });
        }
      }
      cleanSettings.noalbsCommandsList = validCmds;
    }
  }

  // Validate youtubeTitleReplacements array
  if (settings.youtubeTitleReplacements !== undefined) {
    if (Array.isArray(settings.youtubeTitleReplacements)) {
      cleanSettings.youtubeTitleReplacements = normalizeYoutubeTitleReplacements(settings.youtubeTitleReplacements);
    } else {
      console.warn('Invalid type for youtubeTitleReplacements: expected array');
      rejectedKeys.push('youtubeTitleReplacements');
    }
  }

  // Validate showTodoList (it's in SETTINGS_CONFIG but handle explicitly for clarity)
  if (settings.showTodoList !== undefined) {
    if (typeof settings.showTodoList === 'boolean') {
      cleanSettings.showTodoList = settings.showTodoList;
    } else {
      console.warn('Invalid type for showTodoList: expected boolean');
      rejectedKeys.push('showTodoList');
    }
  }

  // Validate swapLocationTimePositions
  if (settings.swapLocationTimePositions !== undefined) {
    if (typeof settings.swapLocationTimePositions === 'boolean') {
      cleanSettings.swapLocationTimePositions = settings.swapLocationTimePositions;
    } else {
      console.warn('Invalid type for swapLocationTimePositions: expected boolean');
      rejectedKeys.push('swapLocationTimePositions');
    }
  }

  // Validate minimapScale
  if (settings.minimapScale !== undefined) {
    if (typeof settings.minimapScale === 'number') {
      // Clamp between 50 and 200
      cleanSettings.minimapScale = Math.min(Math.max(settings.minimapScale, 50), 200);
    } else if (typeof settings.minimapScale === 'string') {
      // Try to parse string
      const parsed = parseInt(settings.minimapScale, 10);
      if (!isNaN(parsed)) {
        cleanSettings.minimapScale = Math.min(Math.max(parsed, 50), 200);
      } else {
        console.warn('Invalid type for minimapScale: expected number');
        rejectedKeys.push('minimapScale');
      }
    } else {
      console.warn('Invalid type for minimapScale: expected number');
      rejectedKeys.push('minimapScale');
    }
  }

  // Validate showBackground
  if (settings.showBackground !== undefined) {
    if (typeof settings.showBackground === 'boolean') {
      cleanSettings.showBackground = settings.showBackground;
    } else {
      console.warn('Invalid type for showBackground: expected boolean');
      rejectedKeys.push('showBackground');
    }
  }

  // Validate mapStyle
  if (settings.mapStyle !== undefined) {
    const validStyles = ['auto', 'dark', 'gta5'];
    if (typeof settings.mapStyle === 'string') {
      if (validStyles.includes(settings.mapStyle)) {
        cleanSettings.mapStyle = settings.mapStyle as any;
      } else if (settings.mapStyle === 'standard' || settings.mapStyle === 'gta') {
        cleanSettings.mapStyle = 'gta5';
      } else {
        cleanSettings.mapStyle = 'auto';
        console.warn('Invalid value for mapStyle, defaulting to auto');
      }
    }
  }

  // Validate bitrateAnchor
  if (settings.bitrateAnchor !== undefined) {
    const validAnchors = ['location', 'time'];
    if (typeof settings.bitrateAnchor === 'string' && validAnchors.includes(settings.bitrateAnchor)) {
      cleanSettings.bitrateAnchor = settings.bitrateAnchor as any;
    } else {
      cleanSettings.bitrateAnchor = 'location';
    }
  }

  // Validate Map Settings
  if (settings.mapFormat !== undefined) {
    if (settings.mapFormat === '1080p' || settings.mapFormat === '720p' || settings.mapFormat === '1080x1920' || settings.mapFormat === '720x1280' || settings.mapFormat === 'fill') {
      cleanSettings.mapFormat = settings.mapFormat;
    }
  }
  if (settings.mapShowSpeed !== undefined) cleanSettings.mapShowSpeed = Boolean(settings.mapShowSpeed);
  if (settings.mapShowTime !== undefined) cleanSettings.mapShowTime = Boolean(settings.mapShowTime);
  if (settings.mapShowAltitude !== undefined) cleanSettings.mapShowAltitude = Boolean(settings.mapShowAltitude);
  if (settings.mapShowCoords !== undefined) cleanSettings.mapShowCoords = Boolean(settings.mapShowCoords);
  if (settings.mapShowLocation !== undefined) cleanSettings.mapShowLocation = Boolean(settings.mapShowLocation);
  if (settings.mapShowHeading !== undefined) cleanSettings.mapShowHeading = Boolean(settings.mapShowHeading);
  if (settings.mapShowStatus !== undefined) cleanSettings.mapShowStatus = Boolean(settings.mapShowStatus);
  if (settings.mapShowTrail !== undefined) cleanSettings.mapShowTrail = Boolean(settings.mapShowTrail);
  if (settings.mapShowHud !== undefined) cleanSettings.mapShowHud = Boolean(settings.mapShowHud);
  if (settings.mapShowControls !== undefined) cleanSettings.mapShowControls = Boolean(settings.mapShowControls);
  if (typeof settings.mapPitch === 'number') cleanSettings.mapPitch = Math.max(0, Math.min(60, settings.mapPitch));
  if (typeof settings.mapZoom === 'number') cleanSettings.mapZoom = Math.max(1, Math.min(20, settings.mapZoom));
  if (typeof settings.mapUiScale === 'number' && !isNaN(settings.mapUiScale)) cleanSettings.mapUiScale = Math.max(0.5, Math.min(2.5, settings.mapUiScale));

  // Log any rejected keys (potential malicious entries)
  for (const key of Object.keys(settings)) {
    if (!VALID_SETTINGS_KEYS.has(key)) {
      rejectedKeys.push(key);
    }
  }

  if (rejectedKeys.length > 0) {
    const unknownSuspiciousKeys = rejectedKeys.filter(key => !DEPRECATED_SETTINGS_KEYS.has(key));
    if (unknownSuspiciousKeys.length > 0) {
      console.warn('🚨 Rejected malicious/invalid settings keys:', unknownSuspiciousKeys);
    }
  }

  // Ensure all required settings are present with defaults
  const completeSettings: OverlaySettings = {
    locationDisplay: cleanSettings.locationDisplay ?? DEFAULT_OVERLAY_SETTINGS.locationDisplay,
    customLocation: cleanSettings.customLocation ?? DEFAULT_OVERLAY_SETTINGS.customLocation,
    showCountryName: cleanSettings.showCountryName ?? DEFAULT_OVERLAY_SETTINGS.showCountryName,
    showWeather: cleanSettings.showWeather ?? DEFAULT_OVERLAY_SETTINGS.showWeather,
    showWeatherWarnings: cleanSettings.showWeatherWarnings ?? DEFAULT_OVERLAY_SETTINGS.showWeatherWarnings,
    weatherWarningSensitivity: (cleanSettings.weatherWarningSensitivity === 'all' || cleanSettings.weatherWarningSensitivity === 'severe')
      ? cleanSettings.weatherWarningSensitivity
      : DEFAULT_OVERLAY_SETTINGS.weatherWarningSensitivity,
    weatherWarningPreview: typeof cleanSettings.weatherWarningPreview === 'boolean'
      ? cleanSettings.weatherWarningPreview
      : DEFAULT_OVERLAY_SETTINGS.weatherWarningPreview,
    weatherScale: typeof cleanSettings.weatherScale === 'number'
      ? Math.min(Math.max(cleanSettings.weatherScale, 0.5), 3.0)
      : DEFAULT_OVERLAY_SETTINGS.weatherScale,
    showTimeWeatherLocation: cleanSettings.showTimeWeatherLocation ?? DEFAULT_OVERLAY_SETTINGS.showTimeWeatherLocation,
    weatherConditionDisplay: cleanSettings.weatherConditionDisplay ?? DEFAULT_OVERLAY_SETTINGS.weatherConditionDisplay,
    temperatureUnit: (cleanSettings.temperatureUnit === 'F' || cleanSettings.temperatureUnit === 'both')
      ? cleanSettings.temperatureUnit
      : DEFAULT_OVERLAY_SETTINGS.temperatureUnit,
    showTime: cleanSettings.showTime ?? DEFAULT_OVERLAY_SETTINGS.showTime,
    showDate: cleanSettings.showDate ?? DEFAULT_OVERLAY_SETTINGS.showDate,
    showMinimap: cleanSettings.showMinimap ?? DEFAULT_OVERLAY_SETTINGS.showMinimap,
    minimapSpeedBased: cleanSettings.minimapSpeedBased ?? DEFAULT_OVERLAY_SETTINGS.minimapSpeedBased,
    mapZoomLevel: cleanSettings.mapZoomLevel ?? DEFAULT_OVERLAY_SETTINGS.mapZoomLevel,
    customMapZoom: (typeof cleanSettings.customMapZoom === 'number' && !isNaN(cleanSettings.customMapZoom))
      ? Math.min(20, Math.max(1, cleanSettings.customMapZoom))
      : (DEFAULT_OVERLAY_SETTINGS.customMapZoom ?? 15),
    altitudeDisplay: cleanSettings.altitudeDisplay ?? DEFAULT_OVERLAY_SETTINGS.altitudeDisplay,
    speedDisplay: cleanSettings.speedDisplay ?? DEFAULT_OVERLAY_SETTINGS.speedDisplay,
    todos: cleanSettings.todos ?? DEFAULT_OVERLAY_SETTINGS.todos,
    urls: cleanSettings.urls ?? DEFAULT_OVERLAY_SETTINGS.urls,
    showTodoList: cleanSettings.showTodoList ?? DEFAULT_OVERLAY_SETTINGS.showTodoList,
    swapLocationTimePositions: cleanSettings.swapLocationTimePositions ?? DEFAULT_OVERLAY_SETTINGS.swapLocationTimePositions,
    minimapScale: cleanSettings.minimapScale ?? DEFAULT_OVERLAY_SETTINGS.minimapScale,
    showBackground: cleanSettings.showBackground ?? DEFAULT_OVERLAY_SETTINGS.showBackground,
    mapStyle: cleanSettings.mapStyle ?? DEFAULT_OVERLAY_SETTINGS.mapStyle,
    mapFormat: cleanSettings.mapFormat ?? DEFAULT_OVERLAY_SETTINGS.mapFormat,
    mapShowSpeed: cleanSettings.mapShowSpeed ?? DEFAULT_OVERLAY_SETTINGS.mapShowSpeed,
    mapShowTime: cleanSettings.mapShowTime ?? DEFAULT_OVERLAY_SETTINGS.mapShowTime,
    mapShowAltitude: cleanSettings.mapShowAltitude ?? DEFAULT_OVERLAY_SETTINGS.mapShowAltitude,
    mapShowCoords: cleanSettings.mapShowCoords ?? DEFAULT_OVERLAY_SETTINGS.mapShowCoords,
    mapShowLocation: cleanSettings.mapShowLocation ?? DEFAULT_OVERLAY_SETTINGS.mapShowLocation,
    mapShowHeading: cleanSettings.mapShowHeading ?? DEFAULT_OVERLAY_SETTINGS.mapShowHeading,
    mapShowStatus: cleanSettings.mapShowStatus ?? DEFAULT_OVERLAY_SETTINGS.mapShowStatus,
    mapShowTrail: cleanSettings.mapShowTrail ?? DEFAULT_OVERLAY_SETTINGS.mapShowTrail,
    mapShowHud: cleanSettings.mapShowHud ?? DEFAULT_OVERLAY_SETTINGS.mapShowHud,
    mapShowControls: cleanSettings.mapShowControls ?? DEFAULT_OVERLAY_SETTINGS.mapShowControls,
    mapPitch: cleanSettings.mapPitch ?? DEFAULT_OVERLAY_SETTINGS.mapPitch,
    mapZoom: cleanSettings.mapZoom ?? DEFAULT_OVERLAY_SETTINGS.mapZoom,
    mapUiScale: cleanSettings.mapUiScale ?? DEFAULT_OVERLAY_SETTINGS.mapUiScale,
    bitrateDisplay: cleanSettings.bitrateDisplay ?? DEFAULT_OVERLAY_SETTINGS.bitrateDisplay,
    bitrateAnchor: cleanSettings.bitrateAnchor ?? DEFAULT_OVERLAY_SETTINGS.bitrateAnchor,
    showLowBitrateAlert: cleanSettings.showLowBitrateAlert ?? DEFAULT_OVERLAY_SETTINGS.showLowBitrateAlert,
    showBitrateWarnings: cleanSettings.showBitrateWarnings ?? DEFAULT_OVERLAY_SETTINGS.showBitrateWarnings,
    globalFont: cleanSettings.globalFont ?? DEFAULT_OVERLAY_SETTINGS.globalFont,
    globalTheme: cleanSettings.globalTheme ?? DEFAULT_OVERLAY_SETTINGS.globalTheme,
    lowBitrateThreshold: cleanSettings.lowBitrateThreshold ?? DEFAULT_OVERLAY_SETTINGS.lowBitrateThreshold,
    criticalBitrateThreshold: cleanSettings.criticalBitrateThreshold ?? DEFAULT_OVERLAY_SETTINGS.criticalBitrateThreshold,
    lowBitrateAlertScale: typeof cleanSettings.lowBitrateAlertScale === 'number'
      ? Math.min(Math.max(cleanSettings.lowBitrateAlertScale, 0.1), 2.0)
      : DEFAULT_OVERLAY_SETTINGS.lowBitrateAlertScale,
    lowBitrateAlertX: typeof cleanSettings.lowBitrateAlertX === 'number'
      ? Math.min(Math.max(cleanSettings.lowBitrateAlertX, -1000), 1000)
      : DEFAULT_OVERLAY_SETTINGS.lowBitrateAlertX,
    lowBitrateAlertY: typeof cleanSettings.lowBitrateAlertY === 'number'
      ? Math.min(Math.max(cleanSettings.lowBitrateAlertY, -1000), 1000)
      : DEFAULT_OVERLAY_SETTINGS.lowBitrateAlertY,
    lowBitrateAlertFont: (cleanSettings.lowBitrateAlertFont === 'disabled' ||
                          cleanSettings.lowBitrateAlertFont === 'default' ||
                          cleanSettings.lowBitrateAlertFont === 'neon' ||
                          cleanSettings.lowBitrateAlertFont === 'retro' ||
                          cleanSettings.lowBitrateAlertFont === 'bold' ||
                          cleanSettings.lowBitrateAlertFont === 'impact' ||
                          cleanSettings.lowBitrateAlertFont === 'basic')
      ? cleanSettings.lowBitrateAlertFont
      : DEFAULT_OVERLAY_SETTINGS.lowBitrateAlertFont,
    lowBitrateAlertText: typeof cleanSettings.lowBitrateAlertText === 'string'
      ? cleanSettings.lowBitrateAlertText.slice(0, 120)
      : DEFAULT_OVERLAY_SETTINGS.lowBitrateAlertText,
    criticalBitrateAlertText: typeof cleanSettings.criticalBitrateAlertText === 'string'
      ? cleanSettings.criticalBitrateAlertText.slice(0, 120)
      : DEFAULT_OVERLAY_SETTINGS.criticalBitrateAlertText,
    todoListPosition: cleanSettings.todoListPosition ?? DEFAULT_OVERLAY_SETTINGS.todoListPosition,
    showCalorieTracker: cleanSettings.showCalorieTracker ?? DEFAULT_OVERLAY_SETTINGS.showCalorieTracker,
    calorieGoal: cleanSettings.calorieGoal ?? DEFAULT_OVERLAY_SETTINGS.calorieGoal,
    calorieTrackerScale: typeof cleanSettings.calorieTrackerScale === 'number'
      ? Math.min(Math.max(cleanSettings.calorieTrackerScale, 0.5), 2.0)
      : DEFAULT_OVERLAY_SETTINGS.calorieTrackerScale,
    calorieTrackerX: typeof cleanSettings.calorieTrackerX === 'number'
      ? Math.min(Math.max(cleanSettings.calorieTrackerX, -1000), 1000)
      : DEFAULT_OVERLAY_SETTINGS.calorieTrackerX,
    calorieTrackerY: typeof cleanSettings.calorieTrackerY === 'number'
      ? Math.min(Math.max(cleanSettings.calorieTrackerY, -500), 500)
      : DEFAULT_OVERLAY_SETTINGS.calorieTrackerY,
    minimapX: typeof cleanSettings.minimapX === 'number'
      ? Math.min(Math.max(cleanSettings.minimapX, -2000), 2000)
      : DEFAULT_OVERLAY_SETTINGS.minimapX,
    minimapY: typeof cleanSettings.minimapY === 'number'
      ? Math.min(Math.max(cleanSettings.minimapY, -2000), 2000)
      : DEFAULT_OVERLAY_SETTINGS.minimapY,
    minimapPosition: cleanSettings.minimapPosition ?? DEFAULT_OVERLAY_SETTINGS.minimapPosition,
    socialName: cleanSettings.socialName ?? DEFAULT_OVERLAY_SETTINGS.socialName,
    socialKickEnabled: cleanSettings.socialKickEnabled ?? DEFAULT_OVERLAY_SETTINGS.socialKickEnabled,
    socialTwitchEnabled: cleanSettings.socialTwitchEnabled ?? DEFAULT_OVERLAY_SETTINGS.socialTwitchEnabled,
    socialXEnabled: cleanSettings.socialXEnabled ?? DEFAULT_OVERLAY_SETTINGS.socialXEnabled,

    socialYoutubeEnabled: cleanSettings.socialYoutubeEnabled ?? DEFAULT_OVERLAY_SETTINGS.socialYoutubeEnabled,
    socialInstagramEnabled: cleanSettings.socialInstagramEnabled ?? DEFAULT_OVERLAY_SETTINGS.socialInstagramEnabled,
    socialTiktokEnabled: cleanSettings.socialTiktokEnabled ?? DEFAULT_OVERLAY_SETTINGS.socialTiktokEnabled,
    showSocials: cleanSettings.showSocials ?? DEFAULT_OVERLAY_SETTINGS.showSocials,

    socialPosition: (cleanSettings.socialPosition === 'top-middle' || cleanSettings.socialPosition === 'bottom-middle')
      ? cleanSettings.socialPosition
      : DEFAULT_OVERLAY_SETTINGS.socialPosition,
    socialX: typeof cleanSettings.socialX === 'number'
      ? Math.min(Math.max(cleanSettings.socialX, -2000), 2000)
      : DEFAULT_OVERLAY_SETTINGS.socialX,
    socialY: typeof cleanSettings.socialY === 'number'
      ? Math.min(Math.max(cleanSettings.socialY, -2000), 2000)
      : DEFAULT_OVERLAY_SETTINGS.socialY,
    socialScale: typeof cleanSettings.socialScale === 'number'
      ? Math.min(Math.max(cleanSettings.socialScale, 0.1), 5)
      : DEFAULT_OVERLAY_SETTINGS.socialScale,
    socialTextTheme: (['default', 'neon', 'retro', 'bold', 'impact'] as const).includes(cleanSettings.socialTextTheme as any)
      ? cleanSettings.socialTextTheme as 'default' | 'neon' | 'retro' | 'bold' | 'impact'
      : DEFAULT_OVERLAY_SETTINGS.socialTextTheme,
    socialShowBackground: cleanSettings.socialShowBackground ?? DEFAULT_OVERLAY_SETTINGS.socialShowBackground,
    socialFontFamily: cleanSettings.socialFontFamily ?? DEFAULT_OVERLAY_SETTINGS.socialFontFamily,
    socialLoopAnimation: cleanSettings.socialLoopAnimation ?? DEFAULT_OVERLAY_SETTINGS.socialLoopAnimation,
    socialLoopShowDuration: typeof cleanSettings.socialLoopShowDuration === 'number' ? Math.max(1, cleanSettings.socialLoopShowDuration) : DEFAULT_OVERLAY_SETTINGS.socialLoopShowDuration,
    socialLoopHideDuration: typeof cleanSettings.socialLoopHideDuration === 'number' ? Math.max(1, cleanSettings.socialLoopHideDuration) : DEFAULT_OVERLAY_SETTINGS.socialLoopHideDuration,
    donationGoals: (() => {
      if (!Array.isArray(cleanSettings.donationGoals)) return DEFAULT_OVERLAY_SETTINGS.donationGoals;
      const valid = [];
      for (const g of cleanSettings.donationGoals) {
        if (g && typeof g === 'object' && typeof g.id === 'string' && typeof g.name === 'string' && typeof g.goal === 'number' && typeof g.current === 'number') {
          valid.push({
            id: g.id,
            name: String(g.name).slice(0, 100),
            goal: Math.max(0, g.goal),
            current: Math.max(0, g.current),
            duration: typeof g.duration === 'number' ? Math.min(Math.max(0, g.duration), 1440) : 0,
            lastTriggered: typeof g.lastTriggered === 'number' ? g.lastTriggered : 0,
            hidden: typeof (g as any).hidden === 'boolean' ? (g as any).hidden : false
          });
        }
      }
      return valid;
    })(),
    showDonationGoals: cleanSettings.showDonationGoals ?? DEFAULT_OVERLAY_SETTINGS.showDonationGoals,
    donationGoalsX: typeof cleanSettings.donationGoalsX === 'number' ? cleanSettings.donationGoalsX : DEFAULT_OVERLAY_SETTINGS.donationGoalsX,
    donationGoalsY: typeof cleanSettings.donationGoalsY === 'number' ? cleanSettings.donationGoalsY : DEFAULT_OVERLAY_SETTINGS.donationGoalsY,
    donationGoalsScale: typeof cleanSettings.donationGoalsScale === 'number' ? cleanSettings.donationGoalsScale : DEFAULT_OVERLAY_SETTINGS.donationGoalsScale,
    donoShowBackground: cleanSettings.donoShowBackground ?? DEFAULT_OVERLAY_SETTINGS.donoShowBackground,
    donoGoalText: cleanSettings.donoGoalText ?? DEFAULT_OVERLAY_SETTINGS.donoGoalText,
    streamElementsEnabled: cleanSettings.streamElementsEnabled ?? (typeof cleanSettings.streamElementsToken === 'string' ? !!cleanSettings.streamElementsToken.trim() : DEFAULT_OVERLAY_SETTINGS.streamElementsEnabled),
    streamElementsToken: typeof cleanSettings.streamElementsToken === 'string'
      ? cleanSettings.streamElementsToken
      : DEFAULT_OVERLAY_SETTINGS.streamElementsToken,
    belaboxUrl: typeof cleanSettings.belaboxUrl === 'string'
      ? cleanSettings.belaboxUrl
      : DEFAULT_OVERLAY_SETTINGS.belaboxUrl,
    belaboxPublisherKey: typeof cleanSettings.belaboxPublisherKey === 'string'
      ? cleanSettings.belaboxPublisherKey
      : DEFAULT_OVERLAY_SETTINGS.belaboxPublisherKey,
    bitrateSourceMode: (cleanSettings.bitrateSourceMode === 'auto' ||
                        cleanSettings.bitrateSourceMode === 'belabox' ||
                        cleanSettings.bitrateSourceMode === 'rist')
      ? cleanSettings.bitrateSourceMode
      : DEFAULT_OVERLAY_SETTINGS.bitrateSourceMode,
    ristStatsUrl: typeof cleanSettings.ristStatsUrl === 'string'
      ? cleanSettings.ristStatsUrl.trim().slice(0, 512)
      : DEFAULT_OVERLAY_SETTINGS.ristStatsUrl,
    ristStreamName: typeof cleanSettings.ristStreamName === 'string'
      ? cleanSettings.ristStreamName.trim().slice(0, 120)
      : DEFAULT_OVERLAY_SETTINGS.ristStreamName,
    ristObsSourceName: typeof cleanSettings.ristObsSourceName === 'string'
      ? cleanSettings.ristObsSourceName.trim().slice(0, 120)
      : DEFAULT_OVERLAY_SETTINGS.ristObsSourceName,
    ristMultipath: typeof cleanSettings.ristMultipath === 'boolean'
      ? cleanSettings.ristMultipath
      : DEFAULT_OVERLAY_SETTINGS.ristMultipath,
    twitchRevenueSplit: typeof cleanSettings.twitchRevenueSplit === 'number'
      ? Math.min(Math.max(cleanSettings.twitchRevenueSplit, 0), 100)
      : DEFAULT_OVERLAY_SETTINGS.twitchRevenueSplit,
    donationGoalsDuration: typeof cleanSettings.donationGoalsDuration === 'number'
      ? Math.min(Math.max(cleanSettings.donationGoalsDuration, 0), 1440)
      : DEFAULT_OVERLAY_SETTINGS.donationGoalsDuration,
    timeWeatherLocationScale: typeof cleanSettings.timeWeatherLocationScale === 'number'
      ? Math.min(Math.max(cleanSettings.timeWeatherLocationScale, 0.3), 3.0)
      : DEFAULT_OVERLAY_SETTINGS.timeWeatherLocationScale,
    showSubGoals: cleanSettings.showSubGoals ?? DEFAULT_OVERLAY_SETTINGS.showSubGoals,
    showTotalSubGoal: cleanSettings.showTotalSubGoal ?? DEFAULT_OVERLAY_SETTINGS.showTotalSubGoal,
    showDailySubGoal: cleanSettings.showDailySubGoal ?? DEFAULT_OVERLAY_SETTINGS.showDailySubGoal,
    totalTipGoal: typeof cleanSettings.totalTipGoal === 'number' ? cleanSettings.totalTipGoal : DEFAULT_OVERLAY_SETTINGS.totalTipGoal,
    totalTipCurrent: typeof cleanSettings.totalTipCurrent === 'number' ? cleanSettings.totalTipCurrent : DEFAULT_OVERLAY_SETTINGS.totalTipCurrent,
    dailyTipGoal: typeof cleanSettings.dailyTipGoal === 'number' ? cleanSettings.dailyTipGoal : DEFAULT_OVERLAY_SETTINGS.dailyTipGoal,
    dailyTipCurrent: typeof cleanSettings.dailyTipCurrent === 'number' ? cleanSettings.dailyTipCurrent : DEFAULT_OVERLAY_SETTINGS.dailyTipCurrent,
    dailyTipLastReset: typeof cleanSettings.dailyTipLastReset === 'string' ? cleanSettings.dailyTipLastReset : DEFAULT_OVERLAY_SETTINGS.dailyTipLastReset,
    totalSubGoal: typeof cleanSettings.totalSubGoal === 'number' ? cleanSettings.totalSubGoal : DEFAULT_OVERLAY_SETTINGS.totalSubGoal,
    totalSubCurrent: typeof cleanSettings.totalSubCurrent === 'number' ? cleanSettings.totalSubCurrent : DEFAULT_OVERLAY_SETTINGS.totalSubCurrent,
    dailySubGoal: typeof cleanSettings.dailySubGoal === 'number' ? cleanSettings.dailySubGoal : DEFAULT_OVERLAY_SETTINGS.dailySubGoal,
    dailySubCurrent: typeof cleanSettings.dailySubCurrent === 'number' ? cleanSettings.dailySubCurrent : DEFAULT_OVERLAY_SETTINGS.dailySubCurrent,
    dailySubLastReset: typeof cleanSettings.dailySubLastReset === 'string' ? cleanSettings.dailySubLastReset : DEFAULT_OVERLAY_SETTINGS.dailySubLastReset,
    subGoalsX: typeof cleanSettings.subGoalsX === 'number' ? cleanSettings.subGoalsX : DEFAULT_OVERLAY_SETTINGS.subGoalsX,
    subGoalsY: typeof cleanSettings.subGoalsY === 'number' ? cleanSettings.subGoalsY : DEFAULT_OVERLAY_SETTINGS.subGoalsY,
    subGoalsScale: typeof cleanSettings.subGoalsScale === 'number' ? cleanSettings.subGoalsScale : DEFAULT_OVERLAY_SETTINGS.subGoalsScale,
    subGoalsStyle: (cleanSettings.subGoalsStyle === 'default' || cleanSettings.subGoalsStyle === 'no-bars' || cleanSettings.subGoalsStyle === 'no-background' || cleanSettings.subGoalsStyle === 'text-only') ? cleanSettings.subGoalsStyle : DEFAULT_OVERLAY_SETTINGS.subGoalsStyle,
    subGoalsFont: (cleanSettings.subGoalsFont === 'default' || cleanSettings.subGoalsFont === 'neon' || cleanSettings.subGoalsFont === 'retro' || cleanSettings.subGoalsFont === 'bold' || cleanSettings.subGoalsFont === 'impact') ? cleanSettings.subGoalsFont : DEFAULT_OVERLAY_SETTINGS.subGoalsFont,
    subGoalsShowStroke: cleanSettings.subGoalsShowStroke ?? DEFAULT_OVERLAY_SETTINGS.subGoalsShowStroke,
    subGoalsShowBackground: cleanSettings.subGoalsShowBackground ?? DEFAULT_OVERLAY_SETTINGS.subGoalsShowBackground,
    seAutoSyncTotals: cleanSettings.seAutoSyncTotals ?? DEFAULT_OVERLAY_SETTINGS.seAutoSyncTotals,
    twitchClientId: cleanSettings.twitchClientId ?? DEFAULT_OVERLAY_SETTINGS.twitchClientId,
    twitchToken: cleanSettings.twitchToken ?? DEFAULT_OVERLAY_SETTINGS.twitchToken,
    twitchBroadcasterId: cleanSettings.twitchBroadcasterId ?? DEFAULT_OVERLAY_SETTINGS.twitchBroadcasterId,
    twitchUsername: cleanSettings.twitchUsername ?? DEFAULT_OVERLAY_SETTINGS.twitchUsername,
    combineDateTimeWithLocation: cleanSettings.combineDateTimeWithLocation ?? DEFAULT_OVERLAY_SETTINGS.combineDateTimeWithLocation,
    obsWebsocketUrl: cleanSettings.obsWebsocketUrl ?? DEFAULT_OVERLAY_SETTINGS.obsWebsocketUrl,
    obsWebsocketPort: typeof cleanSettings.obsWebsocketPort === 'number' ? cleanSettings.obsWebsocketPort : (cleanSettings.obsWebsocketPort ? Number(cleanSettings.obsWebsocketPort) : DEFAULT_OVERLAY_SETTINGS.obsWebsocketPort),
    obsWebsocketPassword: cleanSettings.obsWebsocketPassword ?? DEFAULT_OVERLAY_SETTINGS.obsWebsocketPassword,
    obsAutoBackupEnabled: typeof cleanSettings.obsAutoBackupEnabled === 'boolean' ? cleanSettings.obsAutoBackupEnabled : DEFAULT_OVERLAY_SETTINGS.obsAutoBackupEnabled,
    obsAutoBackupIntervalHours: typeof cleanSettings.obsAutoBackupIntervalHours === 'number' && Number.isFinite(cleanSettings.obsAutoBackupIntervalHours)
      ? Math.max(0, Math.min(168, cleanSettings.obsAutoBackupIntervalHours))
      : DEFAULT_OVERLAY_SETTINGS.obsAutoBackupIntervalHours,
    obsSceneSwitchSignal: (cleanSettings.obsSceneSwitchSignal && typeof cleanSettings.obsSceneSwitchSignal === 'object') ? cleanSettings.obsSceneSwitchSignal : DEFAULT_OVERLAY_SETTINGS.obsSceneSwitchSignal,
    obsSourceToggleSignal: (cleanSettings.obsSourceToggleSignal && typeof cleanSettings.obsSourceToggleSignal === 'object') ? cleanSettings.obsSourceToggleSignal : DEFAULT_OVERLAY_SETTINGS.obsSourceToggleSignal,
    obsSourceRemoveSignal: (cleanSettings.obsSourceRemoveSignal && typeof cleanSettings.obsSourceRemoveSignal === 'object') ? cleanSettings.obsSourceRemoveSignal : DEFAULT_OVERLAY_SETTINGS.obsSourceRemoveSignal,
    obsAutoSwitchSceneToggle: cleanSettings.obsAutoSwitchSceneToggle ?? DEFAULT_OVERLAY_SETTINGS.obsAutoSwitchSceneToggle,
    obsOfflineSceneName: cleanSettings.obsOfflineSceneName ?? DEFAULT_OVERLAY_SETTINGS.obsOfflineSceneName,
    obsLiveSceneName: cleanSettings.obsLiveSceneName ?? DEFAULT_OVERLAY_SETTINGS.obsLiveSceneName,
    obsRefreshSceneName: cleanSettings.obsRefreshSceneName ?? DEFAULT_OVERLAY_SETTINGS.obsRefreshSceneName,
    obsLowSceneName: cleanSettings.obsLowSceneName ?? DEFAULT_OVERLAY_SETTINGS.obsLowSceneName,
    obsStartingSceneName: cleanSettings.obsStartingSceneName ?? DEFAULT_OVERLAY_SETTINGS.obsStartingSceneName,
    obsEndingSceneName: cleanSettings.obsEndingSceneName ?? DEFAULT_OVERLAY_SETTINGS.obsEndingSceneName,
    obsPrivacySceneName: cleanSettings.obsPrivacySceneName ?? DEFAULT_OVERLAY_SETTINGS.obsPrivacySceneName,
    obsLowBitrateThreshold: typeof cleanSettings.obsLowBitrateThreshold === 'number' ? Math.max(0, cleanSettings.obsLowBitrateThreshold) : DEFAULT_OVERLAY_SETTINGS.obsLowBitrateThreshold,
    obsRecoveryBitrateThreshold: typeof cleanSettings.obsRecoveryBitrateThreshold === 'number' ? Math.max(0, cleanSettings.obsRecoveryBitrateThreshold) : DEFAULT_OVERLAY_SETTINGS.obsRecoveryBitrateThreshold,
    obsOfflineBitrateThreshold: typeof cleanSettings.obsOfflineBitrateThreshold === 'number' ? Math.max(0, cleanSettings.obsOfflineBitrateThreshold) : DEFAULT_OVERLAY_SETTINGS.obsOfflineBitrateThreshold,
    obsLowBitrateTriggerEnabled: cleanSettings.obsLowBitrateTriggerEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsLowBitrateTriggerEnabled,
    obsOfflineBitrateTriggerEnabled: cleanSettings.obsOfflineBitrateTriggerEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsOfflineBitrateTriggerEnabled,
    obsRttThreshold: typeof cleanSettings.obsRttThreshold === 'number' ? Math.max(150, cleanSettings.obsRttThreshold) : DEFAULT_OVERLAY_SETTINGS.obsRttThreshold,
    obsRttLowTriggerEnabled: cleanSettings.obsRttLowTriggerEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsRttLowTriggerEnabled,
    obsRttOfflineThreshold: typeof cleanSettings.obsRttOfflineThreshold === 'number' ? Math.max(150, cleanSettings.obsRttOfflineThreshold) : DEFAULT_OVERLAY_SETTINGS.obsRttOfflineThreshold,
    obsRttOfflineTriggerEnabled: cleanSettings.obsRttOfflineTriggerEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsRttOfflineTriggerEnabled,
    obsSwitchDelaySeconds: typeof cleanSettings.obsSwitchDelaySeconds === 'number' ? Math.max(1, Math.min(60, cleanSettings.obsSwitchDelaySeconds)) : DEFAULT_OVERLAY_SETTINGS.obsSwitchDelaySeconds,
    obsRecoveryDelaySeconds: typeof cleanSettings.obsRecoveryDelaySeconds === 'number' ? Math.max(1, Math.min(60, cleanSettings.obsRecoveryDelaySeconds)) : DEFAULT_OVERLAY_SETTINGS.obsRecoveryDelaySeconds,
    obsOfflineDelaySeconds: typeof cleanSettings.obsOfflineDelaySeconds === 'number' ? Math.max(1, Math.min(60, cleanSettings.obsOfflineDelaySeconds)) : DEFAULT_OVERLAY_SETTINGS.obsOfflineDelaySeconds,
    obsRetryAttempts: typeof cleanSettings.obsRetryAttempts === 'number' ? Math.max(1, Math.min(20, cleanSettings.obsRetryAttempts)) : DEFAULT_OVERLAY_SETTINGS.obsRetryAttempts,
    obsMuteOnLowBitrate: cleanSettings.obsMuteOnLowBitrate ?? DEFAULT_OVERLAY_SETTINGS.obsMuteOnLowBitrate,
    obsCommandsPublicEnabled: cleanSettings.obsCommandsPublicEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsCommandsPublicEnabled,
    obsCommandsModEnabled: cleanSettings.obsCommandsModEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsCommandsModEnabled,
    obsLowBitrateMessage: cleanSettings.obsLowBitrateMessage ?? DEFAULT_OVERLAY_SETTINGS.obsLowBitrateMessage,
    obsLowBitrateShowStats: cleanSettings.obsLowBitrateShowStats ?? DEFAULT_OVERLAY_SETTINGS.obsLowBitrateShowStats,
    noalbsServerType: cleanSettings.noalbsServerType ?? DEFAULT_OVERLAY_SETTINGS.noalbsServerType,
    rttTriggerEnabled: cleanSettings.rttTriggerEnabled ?? DEFAULT_OVERLAY_SETTINGS.rttTriggerEnabled,
    obsRttRecoveryThreshold: typeof cleanSettings.obsRttRecoveryThreshold === 'number' ? Math.max(0, cleanSettings.obsRttRecoveryThreshold) : DEFAULT_OVERLAY_SETTINGS.obsRttRecoveryThreshold,
    obsCommandPrefix: cleanSettings.obsCommandPrefix ?? DEFAULT_OVERLAY_SETTINGS.obsCommandPrefix,
    obsBotLanguage: cleanSettings.obsBotLanguage ?? DEFAULT_OVERLAY_SETTINGS.obsBotLanguage,
    obsReplyMode: cleanSettings.obsReplyMode ?? DEFAULT_OVERLAY_SETTINGS.obsReplyMode,
    obsChatAlertsEnabled: cleanSettings.obsChatAlertsEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsChatAlertsEnabled,
    obsSwitchOnlyWhileStreaming: cleanSettings.obsSwitchOnlyWhileStreaming ?? DEFAULT_OVERLAY_SETTINGS.obsSwitchOnlyWhileStreaming,
    obsInstantRecovery: cleanSettings.obsInstantRecovery ?? DEFAULT_OVERLAY_SETTINGS.obsInstantRecovery,
    obsChecksBeforeSwitching: typeof cleanSettings.obsChecksBeforeSwitching === 'number' ? Math.max(1, Math.min(60, cleanSettings.obsChecksBeforeSwitching)) : DEFAULT_OVERLAY_SETTINGS.obsChecksBeforeSwitching,
    obsStartingSceneOnGoLive: cleanSettings.obsStartingSceneOnGoLive ?? DEFAULT_OVERLAY_SETTINGS.obsStartingSceneOnGoLive,
    obsStartingSceneCheckSeconds: typeof cleanSettings.obsStartingSceneCheckSeconds === 'number' ? Math.max(60, Math.min(600, cleanSettings.obsStartingSceneCheckSeconds)) : DEFAULT_OVERLAY_SETTINGS.obsStartingSceneCheckSeconds,
    obsStartingSceneMinDelaySeconds: typeof cleanSettings.obsStartingSceneMinDelaySeconds === 'number' ? Math.max(0, Math.min(300, cleanSettings.obsStartingSceneMinDelaySeconds)) : DEFAULT_OVERLAY_SETTINGS.obsStartingSceneMinDelaySeconds,
    obsEndingSceneOnStreamStop: cleanSettings.obsEndingSceneOnStreamStop ?? DEFAULT_OVERLAY_SETTINGS.obsEndingSceneOnStreamStop,
    obsEndingChatMessageEnabled: typeof cleanSettings.obsEndingChatMessageEnabled === 'boolean' ? cleanSettings.obsEndingChatMessageEnabled : DEFAULT_OVERLAY_SETTINGS.obsEndingChatMessageEnabled,
    obsEndingChatMessage: typeof cleanSettings.obsEndingChatMessage === 'string' ? cleanSettings.obsEndingChatMessage.slice(0, 500) : DEFAULT_OVERLAY_SETTINGS.obsEndingChatMessage,
    obsAutoStopStreamOnRaid: cleanSettings.obsAutoStopStreamOnRaid ?? DEFAULT_OVERLAY_SETTINGS.obsAutoStopStreamOnRaid,
    twitchBotToken: cleanSettings.twitchBotToken ?? DEFAULT_OVERLAY_SETTINGS.twitchBotToken,
    twitchBotUserId: cleanSettings.twitchBotUserId ?? DEFAULT_OVERLAY_SETTINGS.twitchBotUserId,
    twitchBotUsername: cleanSettings.twitchBotUsername ?? DEFAULT_OVERLAY_SETTINGS.twitchBotUsername,
    twitchUseCustomBot: cleanSettings.twitchUseCustomBot ?? DEFAULT_OVERLAY_SETTINGS.twitchUseCustomBot,
    kickChannelName: cleanSettings.kickChannelName ?? DEFAULT_OVERLAY_SETTINGS.kickChannelName,
    kickAlertsEnabled: cleanSettings.kickAlertsEnabled ?? DEFAULT_OVERLAY_SETTINGS.kickAlertsEnabled,
    twitchAlertsEnabled: cleanSettings.twitchAlertsEnabled ?? DEFAULT_OVERLAY_SETTINGS.twitchAlertsEnabled,
    noalbsCommandsList: cleanSettings.noalbsCommandsList ?? DEFAULT_OVERLAY_SETTINGS.noalbsCommandsList,
    obsTelemetryEnabled: cleanSettings.obsTelemetryEnabled ?? DEFAULT_OVERLAY_SETTINGS.obsTelemetryEnabled,
    obsTelemetryInterval: typeof cleanSettings.obsTelemetryInterval === 'number' ? Math.max(15, Math.min(300, cleanSettings.obsTelemetryInterval)) : DEFAULT_OVERLAY_SETTINGS.obsTelemetryInterval,
    showDistanceTracker: cleanSettings.showDistanceTracker ?? DEFAULT_OVERLAY_SETTINGS.showDistanceTracker,
    distanceCurrent: typeof cleanSettings.distanceCurrent === 'number' ? cleanSettings.distanceCurrent : DEFAULT_OVERLAY_SETTINGS.distanceCurrent,
    distanceGoal: typeof cleanSettings.distanceGoal === 'number' ? cleanSettings.distanceGoal : DEFAULT_OVERLAY_SETTINGS.distanceGoal,
    distanceUnit: (cleanSettings.distanceUnit === 'mi' || cleanSettings.distanceUnit === 'km' || cleanSettings.distanceUnit === 'm') ? cleanSettings.distanceUnit : DEFAULT_OVERLAY_SETTINGS.distanceUnit,
    distanceTitle: cleanSettings.distanceTitle ?? DEFAULT_OVERLAY_SETTINGS.distanceTitle,
    distanceIcon: cleanSettings.distanceIcon ?? DEFAULT_OVERLAY_SETTINGS.distanceIcon,
    distanceAutoGps: cleanSettings.distanceAutoGps ?? DEFAULT_OVERLAY_SETTINGS.distanceAutoGps,
    distanceColor: (cleanSettings.distanceColor === 'neon-green' || cleanSettings.distanceColor === 'electric-blue' || cleanSettings.distanceColor === 'cyber-pink' || cleanSettings.distanceColor === 'sunset-orange' || cleanSettings.distanceColor === 'gold') ? cleanSettings.distanceColor : DEFAULT_OVERLAY_SETTINGS.distanceColor,
    distanceStyle: (cleanSettings.distanceStyle === 'default' || cleanSettings.distanceStyle === 'compact' || cleanSettings.distanceStyle === 'cyberpunk' || cleanSettings.distanceStyle === 'minimal-bar' || cleanSettings.distanceStyle === 'no-background' || cleanSettings.distanceStyle === 'borderless') ? cleanSettings.distanceStyle : DEFAULT_OVERLAY_SETTINGS.distanceStyle,
    distanceX: typeof cleanSettings.distanceX === 'number' ? Math.min(Math.max(cleanSettings.distanceX, -2000), 2000) : DEFAULT_OVERLAY_SETTINGS.distanceX,
    distanceY: typeof cleanSettings.distanceY === 'number' ? Math.min(Math.max(cleanSettings.distanceY, -2000), 2000) : DEFAULT_OVERLAY_SETTINGS.distanceY,
    distanceScale: typeof cleanSettings.distanceScale === 'number' ? Math.min(Math.max(cleanSettings.distanceScale, 0.3), 3.0) : DEFAULT_OVERLAY_SETTINGS.distanceScale,
    distanceMode: (cleanSettings.distanceMode === 'manual' || cleanSettings.distanceMode === 'destination') ? cleanSettings.distanceMode : DEFAULT_OVERLAY_SETTINGS.distanceMode,
    destinationLat: typeof cleanSettings.destinationLat === 'number' ? cleanSettings.destinationLat : DEFAULT_OVERLAY_SETTINGS.destinationLat,
    destinationLon: typeof cleanSettings.destinationLon === 'number' ? cleanSettings.destinationLon : DEFAULT_OVERLAY_SETTINGS.destinationLon,
    destinationName: cleanSettings.destinationName ?? DEFAULT_OVERLAY_SETTINGS.destinationName,
    startLat: typeof cleanSettings.startLat === 'number' ? cleanSettings.startLat : (cleanSettings.startLat === null ? null : undefined),
    startLon: typeof cleanSettings.startLon === 'number' ? cleanSettings.startLon : (cleanSettings.startLon === null ? null : undefined),
    autoSetStartOnGps: cleanSettings.autoSetStartOnGps ?? DEFAULT_OVERLAY_SETTINGS.autoSetStartOnGps,
    isTestingFill: typeof cleanSettings.isTestingFill === 'boolean' ? cleanSettings.isTestingFill : undefined,
    testFillProgress: typeof cleanSettings.testFillProgress === 'number' ? cleanSettings.testFillProgress : undefined,
    todoTitle: cleanSettings.todoTitle ?? DEFAULT_OVERLAY_SETTINGS.todoTitle,
    todoTitleScale: typeof cleanSettings.todoTitleScale === 'number' ? Math.min(Math.max(cleanSettings.todoTitleScale, 0.3), 3.0) : DEFAULT_OVERLAY_SETTINGS.todoTitleScale,
    todoChallengeSubsLabel: cleanSettings.todoChallengeSubsLabel ?? DEFAULT_OVERLAY_SETTINGS.todoChallengeSubsLabel,
    todoDailySubsLabel: cleanSettings.todoDailySubsLabel ?? DEFAULT_OVERLAY_SETTINGS.todoDailySubsLabel,
    todoTotalSubsLabel: cleanSettings.todoTotalSubsLabel ?? DEFAULT_OVERLAY_SETTINGS.todoTotalSubsLabel,
    todoX: typeof cleanSettings.todoX === 'number' ? Math.min(Math.max(cleanSettings.todoX, -2000), 2000) : DEFAULT_OVERLAY_SETTINGS.todoX,
    todoY: typeof cleanSettings.todoY === 'number' ? Math.min(Math.max(cleanSettings.todoY, -2000), 2000) : DEFAULT_OVERLAY_SETTINGS.todoY,
    todoScale: typeof cleanSettings.todoScale === 'number' ? Math.min(Math.max(cleanSettings.todoScale, 0.3), 3.0) : DEFAULT_OVERLAY_SETTINGS.todoScale,
    todoShowBackground: cleanSettings.todoShowBackground ?? DEFAULT_OVERLAY_SETTINGS.todoShowBackground,
    minimapShape: (cleanSettings.minimapShape === 'circle' || cleanSettings.minimapShape === 'square') ? cleanSettings.minimapShape : DEFAULT_OVERLAY_SETTINGS.minimapShape,
    distanceFont: cleanSettings.distanceFont ?? DEFAULT_OVERLAY_SETTINGS.distanceFont,
    distanceShowCurrentLocation: cleanSettings.distanceShowCurrentLocation ?? DEFAULT_OVERLAY_SETTINGS.distanceShowCurrentLocation,
    distanceShowRemaining: cleanSettings.distanceShowRemaining ?? DEFAULT_OVERLAY_SETTINGS.distanceShowRemaining,
    distanceResetTimestamp: typeof cleanSettings.distanceResetTimestamp === 'number' ? cleanSettings.distanceResetTimestamp : DEFAULT_OVERLAY_SETTINGS.distanceResetTimestamp,
    shoutout: cleanSettings.shoutout ?? DEFAULT_OVERLAY_SETTINGS.shoutout,
    shoutoutAnnouncementTemplate: cleanSettings.shoutoutAnnouncementTemplate ?? DEFAULT_OVERLAY_SETTINGS.shoutoutAnnouncementTemplate,
    shoutoutX: typeof cleanSettings.shoutoutX === 'number' ? cleanSettings.shoutoutX : DEFAULT_OVERLAY_SETTINGS.shoutoutX,
    shoutoutY: typeof cleanSettings.shoutoutY === 'number' ? cleanSettings.shoutoutY : DEFAULT_OVERLAY_SETTINGS.shoutoutY,
    shoutoutScale: typeof cleanSettings.shoutoutScale === 'number' ? cleanSettings.shoutoutScale : DEFAULT_OVERLAY_SETTINGS.shoutoutScale,
    shoutoutDuration: typeof cleanSettings.shoutoutDuration === 'number' ? Math.min(Math.max(cleanSettings.shoutoutDuration, 5), 120) : DEFAULT_OVERLAY_SETTINGS.shoutoutDuration,
    shoutoutPermBroadcaster: typeof cleanSettings.shoutoutPermBroadcaster === 'boolean' ? cleanSettings.shoutoutPermBroadcaster : DEFAULT_OVERLAY_SETTINGS.shoutoutPermBroadcaster,
    shoutoutPermMods: typeof cleanSettings.shoutoutPermMods === 'boolean' ? cleanSettings.shoutoutPermMods : DEFAULT_OVERLAY_SETTINGS.shoutoutPermMods,
    shoutoutPermVips: typeof cleanSettings.shoutoutPermVips === 'boolean' ? cleanSettings.shoutoutPermVips : DEFAULT_OVERLAY_SETTINGS.shoutoutPermVips,
    obsStreamCommandsEnabled: typeof cleanSettings.obsStreamCommandsEnabled === 'boolean' ? cleanSettings.obsStreamCommandsEnabled : DEFAULT_OVERLAY_SETTINGS.obsStreamCommandsEnabled,
    obsStreamCommandSignal: (cleanSettings.obsStreamCommandSignal && typeof cleanSettings.obsStreamCommandSignal === 'object') ? cleanSettings.obsStreamCommandSignal : DEFAULT_OVERLAY_SETTINGS.obsStreamCommandSignal,
    enableResourceOptimization: cleanSettings.enableResourceOptimization ?? DEFAULT_OVERLAY_SETTINGS.enableResourceOptimization,
    bitratePollIntervalLive: typeof cleanSettings.bitratePollIntervalLive === 'number' ? cleanSettings.bitratePollIntervalLive : DEFAULT_OVERLAY_SETTINGS.bitratePollIntervalLive,
    bitratePollIntervalOffline: typeof cleanSettings.bitratePollIntervalOffline === 'number' ? cleanSettings.bitratePollIntervalOffline : DEFAULT_OVERLAY_SETTINGS.bitratePollIntervalOffline,
    bitrateCacheTtlMs: typeof cleanSettings.bitrateCacheTtlMs === 'number' ? cleanSettings.bitrateCacheTtlMs : DEFAULT_OVERLAY_SETTINGS.bitrateCacheTtlMs,
    saveDebounceDelay: typeof cleanSettings.saveDebounceDelay === 'number' ? cleanSettings.saveDebounceDelay : DEFAULT_OVERLAY_SETTINGS.saveDebounceDelay,
    customLocationDebounceDelay: typeof cleanSettings.customLocationDebounceDelay === 'number' ? cleanSettings.customLocationDebounceDelay : DEFAULT_OVERLAY_SETTINGS.customLocationDebounceDelay,
    twitchSyncInterval: typeof cleanSettings.twitchSyncInterval === 'number' ? cleanSettings.twitchSyncInterval : DEFAULT_OVERLAY_SETTINGS.twitchSyncInterval,
    weatherUpdateInterval: typeof cleanSettings.weatherUpdateInterval === 'number' ? cleanSettings.weatherUpdateInterval : DEFAULT_OVERLAY_SETTINGS.weatherUpdateInterval,
    bitrateUpdateInterval: typeof cleanSettings.bitrateUpdateInterval === 'number' ? cleanSettings.bitrateUpdateInterval : DEFAULT_OVERLAY_SETTINGS.bitrateUpdateInterval,
    settingsPollingInterval: typeof cleanSettings.settingsPollingInterval === 'number' ? cleanSettings.settingsPollingInterval : DEFAULT_OVERLAY_SETTINGS.settingsPollingInterval,
    autoSwitchPollInterval: typeof cleanSettings.autoSwitchPollInterval === 'number' ? cleanSettings.autoSwitchPollInterval : DEFAULT_OVERLAY_SETTINGS.autoSwitchPollInterval,
    mapMinIntervalSlow: typeof cleanSettings.mapMinIntervalSlow === 'number' ? cleanSettings.mapMinIntervalSlow : DEFAULT_OVERLAY_SETTINGS.mapMinIntervalSlow,
    mapMinIntervalMed: typeof cleanSettings.mapMinIntervalMed === 'number' ? cleanSettings.mapMinIntervalMed : DEFAULT_OVERLAY_SETTINGS.mapMinIntervalMed,
    mapMinIntervalFast: typeof cleanSettings.mapMinIntervalFast === 'number' ? cleanSettings.mapMinIntervalFast : DEFAULT_OVERLAY_SETTINGS.mapMinIntervalFast,
    gpsFreshnessTimeout: typeof cleanSettings.gpsFreshnessTimeout === 'number' ? cleanSettings.gpsFreshnessTimeout : DEFAULT_OVERLAY_SETTINGS.gpsFreshnessTimeout,
    gpsStaleTimeout: typeof cleanSettings.gpsStaleTimeout === 'number' ? cleanSettings.gpsStaleTimeout : DEFAULT_OVERLAY_SETTINGS.gpsStaleTimeout,
    minimapHideDelay: typeof cleanSettings.minimapHideDelay === 'number' ? cleanSettings.minimapHideDelay : DEFAULT_OVERLAY_SETTINGS.minimapHideDelay,
    speedHideDelay: typeof cleanSettings.speedHideDelay === 'number' ? cleanSettings.speedHideDelay : DEFAULT_OVERLAY_SETTINGS.speedHideDelay,
    minimapSpeedGracePeriod: typeof cleanSettings.minimapSpeedGracePeriod === 'number' ? cleanSettings.minimapSpeedGracePeriod : DEFAULT_OVERLAY_SETTINGS.minimapSpeedGracePeriod,
    overlayFadeTimeout: typeof cleanSettings.overlayFadeTimeout === 'number' ? cleanSettings.overlayFadeTimeout : DEFAULT_OVERLAY_SETTINGS.overlayFadeTimeout,
    rtirlPullKey: typeof cleanSettings.rtirlPullKey === 'string' ? cleanSettings.rtirlPullKey : DEFAULT_OVERLAY_SETTINGS.rtirlPullKey,
    locationIqKey: typeof cleanSettings.locationIqKey === 'string' ? cleanSettings.locationIqKey : DEFAULT_OVERLAY_SETTINGS.locationIqKey,
    openWeatherKey: typeof cleanSettings.openWeatherKey === 'string' ? cleanSettings.openWeatherKey : DEFAULT_OVERLAY_SETTINGS.openWeatherKey,
    pulsoidToken: typeof cleanSettings.pulsoidToken === 'string' ? cleanSettings.pulsoidToken : DEFAULT_OVERLAY_SETTINGS.pulsoidToken,
    discordPicWebhookUrl: typeof cleanSettings.discordPicWebhookUrl === 'string' ? cleanSettings.discordPicWebhookUrl : DEFAULT_OVERLAY_SETTINGS.discordPicWebhookUrl,
    picCommandEnabled: typeof cleanSettings.picCommandEnabled === 'boolean' ? cleanSettings.picCommandEnabled : DEFAULT_OVERLAY_SETTINGS.picCommandEnabled,
    picPointsEnabled: typeof cleanSettings.picPointsEnabled === 'boolean' ? cleanSettings.picPointsEnabled : DEFAULT_OVERLAY_SETTINGS.picPointsEnabled,
    picPointsCost: typeof cleanSettings.picPointsCost === 'number' && cleanSettings.picPointsCost >= 0 ? cleanSettings.picPointsCost : DEFAULT_OVERLAY_SETTINGS.picPointsCost,
    picCooldownSeconds: typeof cleanSettings.picCooldownSeconds === 'number' && cleanSettings.picCooldownSeconds >= 0 ? cleanSettings.picCooldownSeconds : DEFAULT_OVERLAY_SETTINGS.picCooldownSeconds,
    picShowOnOverlay: typeof cleanSettings.picShowOnOverlay === 'boolean' ? cleanSettings.picShowOnOverlay : DEFAULT_OVERLAY_SETTINGS.picShowOnOverlay,
    picChatAlertEnabled: typeof cleanSettings.picChatAlertEnabled === 'boolean' ? cleanSettings.picChatAlertEnabled : DEFAULT_OVERLAY_SETTINGS.picChatAlertEnabled,
    picCustomMessage: typeof cleanSettings.picCustomMessage === 'string' ? cleanSettings.picCustomMessage : DEFAULT_OVERLAY_SETTINGS.picCustomMessage,
    discordClipWebhookUrl: typeof cleanSettings.discordClipWebhookUrl === 'string' ? cleanSettings.discordClipWebhookUrl : DEFAULT_OVERLAY_SETTINGS.discordClipWebhookUrl,
    clipCommandEnabled: typeof cleanSettings.clipCommandEnabled === 'boolean' ? cleanSettings.clipCommandEnabled : DEFAULT_OVERLAY_SETTINGS.clipCommandEnabled,
    clipSourceMode: cleanSettings.clipSourceMode === 'obs' || cleanSettings.clipSourceMode === 'twitch' ? cleanSettings.clipSourceMode : DEFAULT_OVERLAY_SETTINGS.clipSourceMode,
    clipPointsEnabled: typeof cleanSettings.clipPointsEnabled === 'boolean' ? cleanSettings.clipPointsEnabled : DEFAULT_OVERLAY_SETTINGS.clipPointsEnabled,
    clipPointsCost: typeof cleanSettings.clipPointsCost === 'number' && cleanSettings.clipPointsCost >= 0 ? cleanSettings.clipPointsCost : DEFAULT_OVERLAY_SETTINGS.clipPointsCost,
    clipCooldownSeconds: typeof cleanSettings.clipCooldownSeconds === 'number' && cleanSettings.clipCooldownSeconds >= 0 ? cleanSettings.clipCooldownSeconds : DEFAULT_OVERLAY_SETTINGS.clipCooldownSeconds,
    clipDefaultDuration: typeof cleanSettings.clipDefaultDuration === 'number' && cleanSettings.clipDefaultDuration > 0 ? cleanSettings.clipDefaultDuration : DEFAULT_OVERLAY_SETTINGS.clipDefaultDuration,
    clipMaxDuration: typeof cleanSettings.clipMaxDuration === 'number' && cleanSettings.clipMaxDuration > 0 ? cleanSettings.clipMaxDuration : DEFAULT_OVERLAY_SETTINGS.clipMaxDuration,
    clipMinDuration: typeof cleanSettings.clipMinDuration === 'number' && cleanSettings.clipMinDuration > 0 ? cleanSettings.clipMinDuration : DEFAULT_OVERLAY_SETTINGS.clipMinDuration,
    clipShowOnOverlay: typeof cleanSettings.clipShowOnOverlay === 'boolean' ? cleanSettings.clipShowOnOverlay : DEFAULT_OVERLAY_SETTINGS.clipShowOnOverlay,
    clipChatAlertEnabled: typeof cleanSettings.clipChatAlertEnabled === 'boolean' ? cleanSettings.clipChatAlertEnabled : DEFAULT_OVERLAY_SETTINGS.clipChatAlertEnabled,
    clipCustomMessage: typeof cleanSettings.clipCustomMessage === 'string' ? cleanSettings.clipCustomMessage : DEFAULT_OVERLAY_SETTINGS.clipCustomMessage,
    clipDiscordEnabled: typeof cleanSettings.clipDiscordEnabled === 'boolean' ? cleanSettings.clipDiscordEnabled : DEFAULT_OVERLAY_SETTINGS.clipDiscordEnabled,
    clipDiscordDeliveryMode:
      cleanSettings.clipDiscordDeliveryMode === 'video_auto' ||
      cleanSettings.clipDiscordDeliveryMode === 'video_boosted' ||
      cleanSettings.clipDiscordDeliveryMode === 'embed_only'
        ? cleanSettings.clipDiscordDeliveryMode
        : DEFAULT_OVERLAY_SETTINGS.clipDiscordDeliveryMode,
    clipAllowCustomTitle: typeof cleanSettings.clipAllowCustomTitle === 'boolean' ? cleanSettings.clipAllowCustomTitle : DEFAULT_OVERLAY_SETTINGS.clipAllowCustomTitle,
    youtubeTitleSyncEnabled: typeof cleanSettings.youtubeTitleSyncEnabled === 'boolean' ? cleanSettings.youtubeTitleSyncEnabled : DEFAULT_OVERLAY_SETTINGS.youtubeTitleSyncEnabled,
    youtubeConnected: typeof cleanSettings.youtubeConnected === 'boolean' ? cleanSettings.youtubeConnected : DEFAULT_OVERLAY_SETTINGS.youtubeConnected,
    youtubeHasClientConfig: typeof cleanSettings.youtubeHasClientConfig === 'boolean' ? cleanSettings.youtubeHasClientConfig : DEFAULT_OVERLAY_SETTINGS.youtubeHasClientConfig,
    youtubeChannelId: typeof cleanSettings.youtubeChannelId === 'string' ? cleanSettings.youtubeChannelId.slice(0, 128) : DEFAULT_OVERLAY_SETTINGS.youtubeChannelId,
    youtubeChannelTitle: typeof cleanSettings.youtubeChannelTitle === 'string' ? cleanSettings.youtubeChannelTitle.slice(0, 150) : DEFAULT_OVERLAY_SETTINGS.youtubeChannelTitle,
    youtubeLastSyncedTitle: typeof cleanSettings.youtubeLastSyncedTitle === 'string' ? cleanSettings.youtubeLastSyncedTitle.slice(0, 200) : DEFAULT_OVERLAY_SETTINGS.youtubeLastSyncedTitle,
    youtubeLastSyncedBroadcastId: typeof cleanSettings.youtubeLastSyncedBroadcastId === 'string' ? cleanSettings.youtubeLastSyncedBroadcastId.slice(0, 128) : DEFAULT_OVERLAY_SETTINGS.youtubeLastSyncedBroadcastId,
    youtubeLastSyncedAt: typeof cleanSettings.youtubeLastSyncedAt === 'number' ? Math.max(0, cleanSettings.youtubeLastSyncedAt) : DEFAULT_OVERLAY_SETTINGS.youtubeLastSyncedAt,
    youtubeLastSyncStatus: typeof cleanSettings.youtubeLastSyncStatus === 'string' ? cleanSettings.youtubeLastSyncStatus.slice(0, 300) : DEFAULT_OVERLAY_SETTINGS.youtubeLastSyncStatus,
    youtubeTitleReplacements: Array.isArray(cleanSettings.youtubeTitleReplacements) ? cleanSettings.youtubeTitleReplacements : DEFAULT_OVERLAY_SETTINGS.youtubeTitleReplacements,
    youtubeTitleCaseMode:
      cleanSettings.youtubeTitleCaseMode === 'title_case' ||
      cleanSettings.youtubeTitleCaseMode === 'sentence_case' ||
      cleanSettings.youtubeTitleCaseMode === 'as_is'
        ? cleanSettings.youtubeTitleCaseMode
        : DEFAULT_OVERLAY_SETTINGS.youtubeTitleCaseMode,
    youtubeStripMentionsAndCommands:
      typeof cleanSettings.youtubeStripMentionsAndCommands === 'boolean'
        ? cleanSettings.youtubeStripMentionsAndCommands
        : DEFAULT_OVERLAY_SETTINGS.youtubeStripMentionsAndCommands,
    youtubeAutoScheduleOnEnd: typeof cleanSettings.youtubeAutoScheduleOnEnd === 'boolean' ? cleanSettings.youtubeAutoScheduleOnEnd : DEFAULT_OVERLAY_SETTINGS.youtubeAutoScheduleOnEnd,
    youtubeSchedulePrivacy:
      cleanSettings.youtubeSchedulePrivacy === 'public' ||
      cleanSettings.youtubeSchedulePrivacy === 'unlisted' ||
      cleanSettings.youtubeSchedulePrivacy === 'private'
        ? cleanSettings.youtubeSchedulePrivacy
        : DEFAULT_OVERLAY_SETTINGS.youtubeSchedulePrivacy,
    youtubeScheduleLatency:
      cleanSettings.youtubeScheduleLatency === 'normal' ||
      cleanSettings.youtubeScheduleLatency === 'low' ||
      cleanSettings.youtubeScheduleLatency === 'ultraLow'
        ? cleanSettings.youtubeScheduleLatency
        : DEFAULT_OVERLAY_SETTINGS.youtubeScheduleLatency,
    youtubeScheduleStreamId: typeof cleanSettings.youtubeScheduleStreamId === 'string' ? cleanSettings.youtubeScheduleStreamId.slice(0, 128) : DEFAULT_OVERLAY_SETTINGS.youtubeScheduleStreamId,
    youtubeScheduleDescription: typeof cleanSettings.youtubeScheduleDescription === 'string' ? cleanSettings.youtubeScheduleDescription.slice(0, 5000) : DEFAULT_OVERLAY_SETTINGS.youtubeScheduleDescription,
    youtubeAutoEndOnObsStop: typeof cleanSettings.youtubeAutoEndOnObsStop === 'boolean' ? cleanSettings.youtubeAutoEndOnObsStop : DEFAULT_OVERLAY_SETTINGS.youtubeAutoEndOnObsStop,
    youtubeAutoEndGraceSeconds: typeof cleanSettings.youtubeAutoEndGraceSeconds === 'number' ? Math.max(0, Math.min(120, Math.round(cleanSettings.youtubeAutoEndGraceSeconds))) : DEFAULT_OVERLAY_SETTINGS.youtubeAutoEndGraceSeconds,
    youtubeLastKnownLiveBroadcastId: typeof cleanSettings.youtubeLastKnownLiveBroadcastId === 'string' ? cleanSettings.youtubeLastKnownLiveBroadcastId.slice(0, 128) : DEFAULT_OVERLAY_SETTINGS.youtubeLastKnownLiveBroadcastId,
    youtubeLastAutoScheduledFromBroadcastId: typeof cleanSettings.youtubeLastAutoScheduledFromBroadcastId === 'string' ? cleanSettings.youtubeLastAutoScheduledFromBroadcastId.slice(0, 128) : DEFAULT_OVERLAY_SETTINGS.youtubeLastAutoScheduledFromBroadcastId,
    showCountdown: typeof cleanSettings.showCountdown === 'boolean' ? cleanSettings.showCountdown : DEFAULT_OVERLAY_SETTINGS.showCountdown,
    countdownTitle: typeof cleanSettings.countdownTitle === 'string' ? cleanSettings.countdownTitle.slice(0, 60) : DEFAULT_OVERLAY_SETTINGS.countdownTitle,
    countdownStartSeconds: typeof cleanSettings.countdownStartSeconds === 'number' ? Math.max(0, Math.min(8640000, Math.round(cleanSettings.countdownStartSeconds))) : DEFAULT_OVERLAY_SETTINGS.countdownStartSeconds,
    countdownIsRunning: typeof cleanSettings.countdownIsRunning === 'boolean' ? cleanSettings.countdownIsRunning : DEFAULT_OVERLAY_SETTINGS.countdownIsRunning,
    countdownEndTimestamp: typeof cleanSettings.countdownEndTimestamp === 'number' ? cleanSettings.countdownEndTimestamp : (cleanSettings.countdownEndTimestamp === null ? null : DEFAULT_OVERLAY_SETTINGS.countdownEndTimestamp),
    countdownPausedRemainingMs: typeof cleanSettings.countdownPausedRemainingMs === 'number' ? Math.max(0, cleanSettings.countdownPausedRemainingMs) : DEFAULT_OVERLAY_SETTINGS.countdownPausedRemainingMs,
    countdownStateUpdatedAt: typeof cleanSettings.countdownStateUpdatedAt === 'number' ? Math.max(0, cleanSettings.countdownStateUpdatedAt) : DEFAULT_OVERLAY_SETTINGS.countdownStateUpdatedAt,
    countdownAddOnSub: typeof cleanSettings.countdownAddOnSub === 'boolean' ? cleanSettings.countdownAddOnSub : DEFAULT_OVERLAY_SETTINGS.countdownAddOnSub,
    countdownSubSeconds: typeof cleanSettings.countdownSubSeconds === 'number' ? Math.max(0, Math.min(86400, Math.round(cleanSettings.countdownSubSeconds))) : DEFAULT_OVERLAY_SETTINGS.countdownSubSeconds,
    countdownAddOnDonation: typeof cleanSettings.countdownAddOnDonation === 'boolean' ? cleanSettings.countdownAddOnDonation : DEFAULT_OVERLAY_SETTINGS.countdownAddOnDonation,
    countdownDonoRateMode: (cleanSettings.countdownDonoRateMode === 'per_dollar' || cleanSettings.countdownDonoRateMode === 'per_donation') ? cleanSettings.countdownDonoRateMode : DEFAULT_OVERLAY_SETTINGS.countdownDonoRateMode,
    countdownDonoSeconds: typeof cleanSettings.countdownDonoSeconds === 'number' ? Math.max(0, Math.min(86400, Math.round(cleanSettings.countdownDonoSeconds))) : DEFAULT_OVERLAY_SETTINGS.countdownDonoSeconds,
    countdownDonoMinAmount: typeof cleanSettings.countdownDonoMinAmount === 'number' ? Math.max(0, Math.min(10000, cleanSettings.countdownDonoMinAmount)) : DEFAULT_OVERLAY_SETTINGS.countdownDonoMinAmount,
    countdownDesign: (cleanSettings.countdownDesign === 'glass' || cleanSettings.countdownDesign === 'neon-cyber' || cleanSettings.countdownDesign === 'broadcast-pill' || cleanSettings.countdownDesign === 'arcade-retro' || cleanSettings.countdownDesign === 'tactical-hud' || cleanSettings.countdownDesign === 'minimal-glow') ? cleanSettings.countdownDesign : DEFAULT_OVERLAY_SETTINGS.countdownDesign,
    countdownColor: (cleanSettings.countdownColor === 'cyan' || cleanSettings.countdownColor === 'neon-green' || cleanSettings.countdownColor === 'cyber-pink' || cleanSettings.countdownColor === 'sunset-gold' || cleanSettings.countdownColor === 'crimson' || cleanSettings.countdownColor === 'violet') ? cleanSettings.countdownColor : DEFAULT_OVERLAY_SETTINGS.countdownColor,
    countdownPosition: (cleanSettings.countdownPosition === 'top-center' || cleanSettings.countdownPosition === 'top-left' || cleanSettings.countdownPosition === 'top-right' || cleanSettings.countdownPosition === 'bottom-center' || cleanSettings.countdownPosition === 'bottom-left' || cleanSettings.countdownPosition === 'bottom-right') ? cleanSettings.countdownPosition : DEFAULT_OVERLAY_SETTINGS.countdownPosition,
    countdownShowBackground: typeof cleanSettings.countdownShowBackground === 'boolean' ? cleanSettings.countdownShowBackground : DEFAULT_OVERLAY_SETTINGS.countdownShowBackground,
    countdownScale: typeof cleanSettings.countdownScale === 'number' ? Math.min(Math.max(cleanSettings.countdownScale, 0.3), 3.0) : DEFAULT_OVERLAY_SETTINGS.countdownScale,
    countdownX: typeof cleanSettings.countdownX === 'number' ? Math.min(Math.max(cleanSettings.countdownX, -2000), 2000) : DEFAULT_OVERLAY_SETTINGS.countdownX,
    countdownY: typeof cleanSettings.countdownY === 'number' ? Math.min(Math.max(cleanSettings.countdownY, -2000), 2000) : DEFAULT_OVERLAY_SETTINGS.countdownY,
    countdownLastAddEvent: (() => {
      const ev = settings.countdownLastAddEvent;
      if (!ev || typeof ev !== 'object') return null;
      const e = ev as Record<string, unknown>;
      if (typeof e.id !== 'string' || typeof e.seconds !== 'number' || typeof e.timestamp !== 'number') return null;
      const src = e.source === 'manual' || e.source === 'sub' || e.source === 'donation' || e.source === 'cheer' ? e.source : 'manual';
      return {
        id: e.id.slice(0, 120),
        seconds: Math.round(e.seconds),
        source: src,
        ...(typeof e.label === 'string' ? { label: e.label.slice(0, 60) } : {}),
        ...(typeof e.username === 'string' ? { username: e.username.slice(0, 50) } : {}),
        timestamp: e.timestamp,
      };
    })(),
  };

  return completeSettings;
}

/**
 * Check if settings object contains any suspicious keys
 */
export function detectMaliciousKeys(settings: unknown): string[] {
  if (!settings || typeof settings !== 'object') {
    return [];
  }

  const maliciousKeys: string[] = [];
  const settingsObj = settings as Record<string, unknown>;

  for (const key of Object.keys(settingsObj)) {
    if (!VALID_SETTINGS_KEYS.has(key) && !DEPRECATED_SETTINGS_KEYS.has(key)) {
      maliciousKeys.push(key);
    }
  }

  return maliciousKeys;
} 