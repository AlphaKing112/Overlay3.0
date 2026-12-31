// Centralized settings types and constants

export type LocationDisplayMode = 'neighbourhood' | 'city' | 'state' | 'country' | 'custom' | 'hidden';
export type MapZoomLevel = 'neighbourhood' | 'city' | 'state' | 'country' | 'ocean' | 'continental';
export type DisplayMode = 'always' | 'auto' | 'hidden';
export type BitrateSourceMode = 'auto' | 'belabox' | 'rist';

export type TodoSubSource = 'challenge' | 'daily' | 'total';
export type CountdownDesign = 'glass' | 'neon-cyber' | 'broadcast-pill' | 'arcade-retro' | 'tactical-hud' | 'minimal-glow';
export type CountdownColor = 'cyan' | 'neon-green' | 'cyber-pink' | 'sunset-gold' | 'crimson' | 'violet';
export type CountdownPosition = 'top-center' | 'top-left' | 'top-right' | 'bottom-center' | 'bottom-left' | 'bottom-right';
export type CountdownDonoRateMode = 'per_dollar' | 'per_donation';
export type YoutubeTitleCaseMode = 'title_case' | 'sentence_case' | 'as_is';

export interface CountdownAddEvent {
  id: string;
  seconds: number;
  source: 'manual' | 'sub' | 'donation' | 'cheer';
  label?: string;
  username?: string;
  timestamp: number;
}

export interface TodoItem {
  id: string;
  text: string;
  completed: boolean;
  current?: number;
  goal?: number;
  hidden?: boolean;
  /** 'task' = standard to-do / manual counter; 'sub_challenge' = triggers "do challenge" when subs >= subGoal */
  type?: 'task' | 'sub_challenge';
  subGoal?: number;
  subSource?: TodoSubSource;
  subLabel?: string;
  /** Snapshot of source subs when challenge started or was manually adjusted so it tracks new subs from 0 */
  subBaseline?: number;
}

export interface UrlItem {
  id: string;
  url: string;
  label: string;
  active: boolean;
  type: 'text' | 'embed';
  resolution?: '800x600' | '720p' | '1080p' | 'square' | 'vertical';
  scale?: number;
  x?: number;
  y?: number;
}

export interface DonationGoal {
  id: string;
  name: string;
  goal: number;
  current: number;
  duration?: number;
  lastTriggered?: number;
  hidden?: boolean;
}

export interface ShoutoutData {
  username: string;
  displayName: string;
  avatarUrl?: string;
  gameName?: string;
  title?: string;
  customText?: string;
  active: boolean;
  triggeredAt: number;
  durationSeconds?: number;
}

export interface CommandConfigItem {
  id: string;
  name: string;
  description: string;
  defaultRole: 'Admins' | 'Moderators' | 'Everyone';
  role: 'Admins' | 'Moderators' | 'Everyone';
  enabled: boolean;
  aliases: string[];
}

export interface YoutubeTitleReplacementRule {
  id: string;
  find: string;
  replaceWith: string;
  matchWholeWord?: boolean;
}

export interface OverlaySettings {
  shoutout?: ShoutoutData | null;
  shoutoutAnnouncementTemplate?: string;
  shoutoutX?: number;
  shoutoutY?: number;
  shoutoutScale?: number;
  shoutoutDuration?: number;
  shoutoutPermBroadcaster?: boolean;
  shoutoutPermMods?: boolean;
  shoutoutPermVips?: boolean;
  shoutoutPermEveryone?: boolean;
  locationDisplay: LocationDisplayMode;
  customLocation?: string;
  showCountryName: boolean;
  showWeather: boolean;
  showWeatherWarnings?: boolean;
  weatherWarningSensitivity?: 'all' | 'severe';
  weatherWarningPreview?: boolean;
  weatherScale?: number;
  showTimeWeatherLocation?: boolean;
  weatherConditionDisplay: DisplayMode;
  temperatureUnit?: 'both' | 'F';
  showTime?: boolean;
  showDate?: boolean;
  showMinimap: boolean;
  minimapSpeedBased: boolean;
  mapZoomLevel: MapZoomLevel;
  customMapZoom?: number;
  altitudeDisplay: DisplayMode;
  speedDisplay: DisplayMode;
  todos?: TodoItem[];
  showTodoList?: boolean;
  urls?: UrlItem[];
  showUrls?: boolean;
  swapLocationTimePositions?: boolean;
  minimapScale?: number;
  showBackground?: boolean;
  mapStyle?: 'auto' | 'standard' | 'dark' | 'gta' | 'gta5';
  mapFormat?: '1080p' | '720p' | '1080x1920' | '720x1280' | 'fill';
  mapShowSpeed?: boolean;
  mapShowTime?: boolean;
  mapShowAltitude?: boolean;
  mapShowCoords?: boolean;
  mapShowLocation?: boolean;
  mapShowHeading?: boolean;
  mapShowStatus?: boolean;
  mapShowTrail?: boolean;
  mapShowHud?: boolean;
  mapShowControls?: boolean;
  mapPitch?: number;
  mapZoom?: number;
  mapUiScale?: number;
  bitrateDisplay?: DisplayMode;
  bitrateAnchor?: 'time' | 'location';
  showLowBitrateAlert?: boolean;
  showBitrateWarnings?: boolean;
  globalFont?: string;
  globalTheme?: string;
  lowBitrateThreshold?: number;
  criticalBitrateThreshold?: number;
  lowBitrateAlertScale?: number;
  lowBitrateAlertX?: number;
  lowBitrateAlertY?: number;
  lowBitrateAlertFont?: 'disabled' | 'default' | 'neon' | 'retro' | 'bold' | 'impact' | 'basic';
  lowBitrateAlertText?: string;
  criticalBitrateAlertText?: string;
  todoListPosition?: 'left' | 'right';
  todoTitle?: string;
  todoTitleScale?: number;
  todoChallengeSubsLabel?: string;
  todoDailySubsLabel?: string;
  todoTotalSubsLabel?: string;
  todoX?: number;
  todoY?: number;
  todoScale?: number;
  todoShowBackground?: boolean;
  showCalorieTracker?: boolean;
  calorieGoal?: number;
  calorieTrackerScale?: number;
  calorieTrackerX?: number;
  calorieTrackerY?: number;
  showDistanceTracker?: boolean;
  distanceCurrent?: number;
  distanceGoal?: number;
  distanceUnit?: 'mi' | 'km' | 'm';
  distanceTitle?: string;
  distanceIcon?: string;
  distanceAutoGps?: boolean;
  distanceColor?: 'neon-green' | 'electric-blue' | 'cyber-pink' | 'sunset-orange' | 'gold';
  distanceStyle?: 'default' | 'compact' | 'cyberpunk' | 'minimal-bar' | 'no-background' | 'borderless';
  distanceFont?: 'default' | 'neon' | 'retro' | 'bold' | 'impact';
  distanceShowCurrentLocation?: boolean;
  distanceShowRemaining?: boolean;
  distanceResetTimestamp?: number;
  distanceX?: number;
  distanceY?: number;
  distanceScale?: number;
  distanceMode?: 'manual' | 'destination';
  destinationLat?: number;
  destinationLon?: number;
  destinationName?: string;
  startLat?: number | null;
  startLon?: number | null;
  autoSetStartOnGps?: boolean;
  isTestingFill?: boolean;
  testFillProgress?: number;
  minimapX?: number;
  minimapY?: number;
  minimapPosition?: 'left' | 'right';
  minimapShape?: 'circle' | 'square';
  showSocials?: boolean;
  socialName?: string;
  socialKickEnabled?: boolean;
  socialTwitchEnabled?: boolean;
  socialXEnabled?: boolean;
  socialYoutubeEnabled?: boolean;
  socialInstagramEnabled?: boolean;
  socialTiktokEnabled?: boolean;
  socialPosition?: 'top-middle' | 'bottom-middle';
  socialX?: number;
  socialY?: number;
  socialScale?: number;
  socialTextTheme?: 'default' | 'neon' | 'retro' | 'bold' | 'impact';
  socialShowBackground?: boolean;
  socialFontFamily?: string;
  socialLoopAnimation?: boolean;
  socialLoopShowDuration?: number;
  socialLoopHideDuration?: number;
  donationGoals?: DonationGoal[];
  showDonationGoals?: boolean;
  donationGoalsX?: number;
  donationGoalsY?: number;
  donationGoalsScale?: number;
  donoShowBackground?: boolean;
  donoGoalText?: string;
  streamElementsEnabled?: boolean;
  streamElementsToken?: string;
  belaboxUrl?: string;
  belaboxPublisherKey?: string;
  bitrateSourceMode?: BitrateSourceMode;
  ristStatsUrl?: string;
  ristStreamName?: string;
  ristObsSourceName?: string;
  ristMultipath?: boolean;
  twitchRevenueSplit?: number;
  donationGoalsDuration?: number;
  timeWeatherLocationScale?: number;
  totalTipGoal?: number;
  totalTipCurrent?: number;
  dailyTipGoal?: number;
  dailyTipCurrent?: number;
  dailyTipLastReset?: string;
  showSubGoals?: boolean;
  showTotalSubGoal?: boolean;
  showDailySubGoal?: boolean;
  totalSubGoal?: number;
  totalSubCurrent?: number;
  dailySubGoal?: number;
  dailySubCurrent?: number;
  dailySubLastReset?: string;
  subGoalsX?: number;
  subGoalsY?: number;
  subGoalsScale?: number;
  subGoalsStyle?: 'default' | 'no-bars' | 'no-background' | 'text-only';
  subGoalsFont?: 'default' | 'neon' | 'retro' | 'bold' | 'impact';
  subGoalsShowStroke?: boolean;
  subGoalsShowBackground?: boolean;
  seAutoSyncTotals?: boolean;
  twitchClientId?: string;
  twitchToken?: string;
  twitchBroadcasterId?: string;
  twitchUsername?: string;
  combineDateTimeWithLocation?: boolean;
  obsWebsocketUrl?: string;
  obsWebsocketPort?: number;
  obsWebsocketPassword?: string;
  obsAutoBackupEnabled?: boolean;
  obsAutoBackupIntervalHours?: number;
  obsSceneSwitchSignal?: { sceneName: string; timestamp: number } | null;
  obsSourceToggleSignal?: { sceneName: string; sceneItemId: number; sourceName?: string; enabled: boolean; timestamp: number } | null;
  obsSourceRemoveSignal?: { sceneName: string; sceneItemId: number; sourceName?: string; timestamp: number } | null;
  obsAutoSwitchSceneToggle?: boolean;
  obsOfflineSceneName?: string;
  obsLiveSceneName?: string;
  obsRefreshSceneName?: string;
  obsLowSceneName?: string;
  obsStartingSceneName?: string;
  obsEndingSceneName?: string;
  obsPrivacySceneName?: string;
  obsLowBitrateThreshold?: number;
  obsRecoveryBitrateThreshold?: number;
  obsOfflineBitrateThreshold?: number;
  obsLowBitrateTriggerEnabled?: boolean;
  obsOfflineBitrateTriggerEnabled?: boolean;
  obsRttThreshold?: number;
  obsRttLowTriggerEnabled?: boolean;
  obsRttOfflineThreshold?: number;
  obsRttOfflineTriggerEnabled?: boolean;
  obsSwitchDelaySeconds?: number;
  obsRecoveryDelaySeconds?: number;
  obsOfflineDelaySeconds?: number;
  obsRetryAttempts?: number;
  obsMuteOnLowBitrate?: boolean;
  obsCommandsPublicEnabled?: boolean;
  obsCommandsModEnabled?: boolean;
  obsLowBitrateMessage?: string;
  obsLowBitrateShowStats?: boolean;
  noalbsServerType?: string;
  rttTriggerEnabled?: boolean;
  obsRttRecoveryThreshold?: number;
  obsCommandPrefix?: string;
  obsBotLanguage?: string;
  obsReplyMode?: string;
  obsChatAlertsEnabled?: boolean;
  obsSwitchOnlyWhileStreaming?: boolean;
  obsInstantRecovery?: boolean;
  obsChecksBeforeSwitching?: number;
  obsStartingSceneOnGoLive?: boolean;
  obsStartingSceneCheckSeconds?: number;
  obsStartingSceneMinDelaySeconds?: number;
  obsEndingSceneOnStreamStop?: boolean;
  obsEndingChatMessageEnabled?: boolean;
  obsEndingChatMessage?: string;
  obsAutoStopStreamOnRaid?: boolean;
  twitchBotToken?: string;
  twitchBotUserId?: string;
  twitchBotUsername?: string;
  twitchUseCustomBot?: boolean;
  kickChannelName?: string;
  kickAlertsEnabled?: boolean;
  twitchAlertsEnabled?: boolean;
  noalbsCommandsList?: CommandConfigItem[];
  obsAutoSwitchDebugger?: boolean;
  obsStreamCommandsEnabled?: boolean;
  obsStreamCommandSignal?: { action: 'start' | 'stop' | 'refresh' | 'fix' | 'rec' | 'start_record' | 'stop_record'; timestamp: number } | null;
  obsTelemetryEnabled?: boolean;
  obsTelemetryInterval?: number;
  enableResourceOptimization?: boolean;
  bitratePollIntervalLive?: number;
  bitratePollIntervalOffline?: number;
  bitrateCacheTtlMs?: number;

  // Timing & Interval Configurations (Editable from /settings)
  saveDebounceDelay?: number;
  customLocationDebounceDelay?: number;
  twitchSyncInterval?: number;
  weatherUpdateInterval?: number;
  bitrateUpdateInterval?: number;
  settingsPollingInterval?: number;
  autoSwitchPollInterval?: number;
  mapMinIntervalSlow?: number;
  mapMinIntervalMed?: number;
  mapMinIntervalFast?: number;
  gpsFreshnessTimeout?: number;
  gpsStaleTimeout?: number;
  minimapHideDelay?: number;
  speedHideDelay?: number;
  minimapSpeedGracePeriod?: number;
  overlayFadeTimeout?: number;

  // API Key & Integration Overrides (No .env or config file required)
  rtirlPullKey?: string;
  locationIqKey?: string;
  openWeatherKey?: string;
  pulsoidToken?: string;

  // Stream Snapshot (!pic Command) & Discord Integration
  discordPicWebhookUrl?: string;
  picCommandEnabled?: boolean;
  picPointsEnabled?: boolean;
  picPointsCost?: number;
  picCooldownSeconds?: number;
  picShowOnOverlay?: boolean;
  picChatAlertEnabled?: boolean;
  picCustomMessage?: string;

  // Stream Clipping (!clip Command) & Discord Integration
  discordClipWebhookUrl?: string;
  clipCommandEnabled?: boolean;
  clipSourceMode?: 'twitch' | 'obs';
  clipPointsEnabled?: boolean;
  clipPointsCost?: number;
  clipCooldownSeconds?: number;
  clipDefaultDuration?: number;
  clipMaxDuration?: number;
  clipMinDuration?: number;
  clipShowOnOverlay?: boolean;
  clipChatAlertEnabled?: boolean;
  clipCustomMessage?: string;
  clipDiscordEnabled?: boolean;
  clipDiscordDeliveryMode?: 'video_auto' | 'video_boosted' | 'embed_only';
  clipAllowCustomTitle?: boolean;

  // Twitch -> YouTube Live Title Auto-Sync (secrets stored privately in KV, never in overlay_settings)
  youtubeTitleSyncEnabled?: boolean;
  youtubeConnected?: boolean;
  youtubeHasClientConfig?: boolean;
  youtubeChannelId?: string;
  youtubeChannelTitle?: string;
  youtubeLastSyncedTitle?: string;
  youtubeLastSyncedBroadcastId?: string;
  youtubeLastSyncedAt?: number;
  youtubeLastSyncStatus?: string;
  youtubeTitleReplacements?: YoutubeTitleReplacementRule[];
  youtubeTitleCaseMode?: YoutubeTitleCaseMode;
  youtubeStripMentionsAndCommands?: boolean;
  youtubeAutoScheduleOnEnd?: boolean;
  youtubeSchedulePrivacy?: 'public' | 'unlisted' | 'private';
  youtubeScheduleLatency?: 'normal' | 'low' | 'ultraLow';
  youtubeScheduleStreamId?: string;
  youtubeScheduleDescription?: string;
  youtubeAutoEndOnObsStop?: boolean;
  youtubeAutoEndGraceSeconds?: number;
  youtubeLastKnownLiveBroadcastId?: string;
  youtubeLastAutoScheduledFromBroadcastId?: string;

  // Subathon / Stream Countdown Timer
  showCountdown?: boolean;
  countdownTitle?: string;
  countdownStartSeconds?: number;
  countdownIsRunning?: boolean;
  countdownEndTimestamp?: number | null;
  countdownPausedRemainingMs?: number;
  countdownStateUpdatedAt?: number;
  countdownAddOnSub?: boolean;
  countdownSubSeconds?: number;
  countdownAddOnDonation?: boolean;
  countdownDonoRateMode?: CountdownDonoRateMode;
  countdownDonoSeconds?: number;
  countdownDonoMinAmount?: number;
  countdownDesign?: CountdownDesign;
  countdownColor?: CountdownColor;
  countdownPosition?: CountdownPosition;
  countdownShowBackground?: boolean;
  countdownScale?: number;
  countdownX?: number;
  countdownY?: number;
  countdownLastAddEvent?: CountdownAddEvent | null;
}

// Default settings (single source of truth)
export const DEFAULT_NOALBS_COMMANDS: CommandConfigItem[] = [
  { id: 'alias', name: '!alias', description: 'Add or remove an alias for a command', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'autostop', name: '!autostop', description: 'Enable/disable stopping the stream when you raid another channel', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'bbb', name: '!bbb', description: 'Set the BELABOX max bitrate', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'bbs', name: '!bbs', description: 'Report the BELABOX network interfaces and bitrate', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: ['!bbm'] },
  { id: 'bbsensor', name: '!bbsensor', description: 'Report the BELABOX sensors', defaultRole: 'Everyone', role: 'Everyone', enabled: false, aliases: [] },
  { id: 'bbstart', name: '!bbstart', description: 'Start the BELABOX stream', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'bbstop', name: '!bbstop', description: 'Stop the BELABOX stream', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'bitrate', name: '!bitrate', description: 'Report current stream bitrate, latency RTT, and health status', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: ['!b'] },
  { id: 'rist', name: '!rist', description: 'Report current RIST stream bitrate, RTT latency, quality, and bonded links', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'status', name: '!status', description: 'Report comprehensive stream health, active scene, FPS and dropped frames', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'switch', name: '!switch', description: 'Switch OBS to a specific program scene', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: ['!ss'] },
  { id: 'live', name: '!live', description: 'Switch OBS to the primary Live scene', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: [] },
  { id: 'low', name: '!low', description: 'Switch OBS to the Low Bitrate standby scene', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: [] },
  { id: 'offline', name: '!offline', description: 'Switch OBS to the Offline / BRB scene', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: ['!brb'] },
  { id: 'fix', name: '!fix', description: 'Reconnect the stream sources on the scene on air', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: ['!f'] },
  { id: 'refresh', name: '!refresh', description: 'Run a 6-second feed reset cycle (switch to refresh scene then back to live)', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: ['!ref'] },
  { id: 'starting', name: '!starting', description: 'Switch OBS to the Starting Soon scene', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: [] },
  { id: 'ending', name: '!ending', description: 'Switch OBS to the Stream Ending scene', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: [] },
  { id: 'privacy', name: '!privacy', description: 'Quick safety cut to the Privacy / Pause scene', defaultRole: 'Moderators', role: 'Moderators', enabled: true, aliases: ['!pause'] },
  { id: 'trigger', name: '!trigger', description: 'Dynamically adjust the low bitrate threshold (in kbps)', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'rtrigger', name: '!rtrigger', description: 'Dynamically adjust the RTT latency trigger threshold (in ms)', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'otrigger', name: '!otrigger', description: 'Dynamically adjust the offline bitrate threshold (in kbps)', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'autoswitch', name: '!autoswitch', description: 'Enable or disable automatic bitrate scene switching', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'start', name: '!start', description: 'Start broadcasting stream in OBS', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: ['!startstream', '!golive'] },
  { id: 'stop', name: '!stop', description: 'Stop broadcasting stream in OBS', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: ['!end', '!stopstream'] },
  { id: 'rec', name: '!rec', description: 'Toggle video recording in OBS', defaultRole: 'Admins', role: 'Admins', enabled: true, aliases: [] },
  { id: 'source', name: '!source', description: 'Report active video stream source details', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'server', name: '!server', description: 'Report active stream ingest server and port', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'map', name: '!map', description: 'Display or toggle full map overlay in stream', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'weather', name: '!weather', description: 'Report current local weather and temperature', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'time', name: '!time', description: 'Report stream local time and timezone', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'distance', name: '!distance', description: 'Report GPS distance traveled and active destination progress', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'calories', name: '!calories', description: 'Report burned calorie counter progress', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] },
  { id: 'dono', name: '!dono', description: 'Report live donation goal progress', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: ['!goal'] },
  { id: 'help', name: '!help', description: 'Display list of available commands and documentation', defaultRole: 'Everyone', role: 'Everyone', enabled: true, aliases: [] }
];

export const DEFAULT_OVERLAY_SETTINGS: OverlaySettings = {
  obsStreamCommandsEnabled: true,
  obsStreamCommandSignal: null,
  shoutout: null,
  shoutoutAnnouncementTemplate: '📣 Shoutout to @{username} {game}at {url} !',
  shoutoutX: 0,
  shoutoutY: 0,
  shoutoutScale: 1.0,
  shoutoutDuration: 15,
  shoutoutPermBroadcaster: true,
  shoutoutPermMods: true,
  shoutoutPermVips: false,
  shoutoutPermEveryone: false,
  locationDisplay: 'neighbourhood',
  customLocation: '',
  showCountryName: true,
  showWeather: true,
  showWeatherWarnings: true,
  weatherWarningSensitivity: 'all',
  weatherWarningPreview: false,
  weatherScale: 1.0,
  showTimeWeatherLocation: true,
  weatherConditionDisplay: 'auto',
  temperatureUnit: 'both',
  showTime: true,
  showDate: true,
  showMinimap: false,
  minimapSpeedBased: false,
  mapZoomLevel: 'city',
  customMapZoom: 15,
  altitudeDisplay: 'auto',
  speedDisplay: 'auto',
  todos: [],
  showTodoList: false,
  urls: [],
  showUrls: false,
  swapLocationTimePositions: false,
  minimapScale: 100,
  showBackground: true,
  mapStyle: 'auto',
  mapFormat: '1080p',
  mapShowSpeed: true,
  mapShowTime: true,
  mapShowAltitude: true,
  mapShowCoords: true,
  mapShowLocation: true,
  mapShowHeading: true,
  mapShowStatus: true,
  mapShowTrail: true,
  mapShowHud: true,
  mapShowControls: true,
  mapPitch: 0,
  mapZoom: 15,
  mapUiScale: 1.0,
  bitrateDisplay: 'auto',
  bitrateAnchor: 'location',
  showLowBitrateAlert: true,
  showBitrateWarnings: true,
  globalFont: 'default',
  globalTheme: 'default',
  lowBitrateThreshold: 1300,
  criticalBitrateThreshold: 900,
  lowBitrateAlertScale: 0.6,
  lowBitrateAlertX: 0,
  lowBitrateAlertY: 0,
  lowBitrateAlertFont: 'default',
  lowBitrateAlertText: '',
  criticalBitrateAlertText: '',
  todoListPosition: 'left',
  todoTitle: '',
  todoTitleScale: 1.0,
  todoChallengeSubsLabel: 'SUBS',
  todoDailySubsLabel: 'DAILY SUBS',
  todoTotalSubsLabel: 'TOTAL SUBS',
  todoX: 0,
  todoY: 0,
  todoScale: 1.0,
  todoShowBackground: true,
  showCalorieTracker: false,
  calorieGoal: 500,
  calorieTrackerScale: 1,
  calorieTrackerX: 0,
  calorieTrackerY: 0,
  showDistanceTracker: false,
  distanceCurrent: 154,
  distanceGoal: 378,
  distanceUnit: 'mi',
  distanceTitle: '',
  distanceIcon: '🛼',
  distanceAutoGps: false,
  distanceColor: 'neon-green',
  distanceStyle: 'default',
  distanceFont: 'default',
  distanceShowCurrentLocation: true,
  distanceShowRemaining: true,
  distanceResetTimestamp: 0,
  distanceX: 0,
  distanceY: 0,
  distanceScale: 1.0,
  distanceMode: 'manual',
  destinationLat: 25.7617,
  destinationLon: -80.1918,
  destinationName: 'Destination',
  startLat: undefined,
  startLon: undefined,
  autoSetStartOnGps: true,
  isTestingFill: false,
  testFillProgress: undefined,
  minimapX: 0,
  minimapY: 0,
  minimapPosition: 'left',
  minimapShape: 'circle',
  showSocials: false,
  socialName: 'streamer',
  socialKickEnabled: true,
  socialTwitchEnabled: true,
  socialXEnabled: true,
  socialYoutubeEnabled: true,
  socialInstagramEnabled: false,
  socialTiktokEnabled: false,
  socialPosition: 'top-middle',
  socialX: 0,
  socialY: 0,
  socialScale: 1.0,
  socialTextTheme: 'default',
  socialShowBackground: true,
  socialFontFamily: 'default',
  socialLoopAnimation: false,
  socialLoopShowDuration: 10,
  socialLoopHideDuration: 5,
  donationGoals: [],
  showDonationGoals: false,
  donationGoalsX: 0,
  donationGoalsY: 0,
  donationGoalsScale: 1.0,
  donoShowBackground: true,
  donoGoalText: 'Goal',
  streamElementsEnabled: false,
  streamElementsToken: '',
  belaboxUrl: '',
  belaboxPublisherKey: '',
  bitrateSourceMode: 'auto',
  ristStatsUrl: '',
  ristStreamName: '',
  ristObsSourceName: '',
  ristMultipath: true,
  twitchRevenueSplit: 50,
  donationGoalsDuration: 0,
  timeWeatherLocationScale: 1.0,
  totalTipGoal: 100,
  totalTipCurrent: 0,
  dailyTipGoal: 50,
  dailyTipCurrent: 0,
  dailyTipLastReset: '',
  showSubGoals: false,
  showTotalSubGoal: true,
  showDailySubGoal: false,
  totalSubGoal: 100,
  totalSubCurrent: 0,
  dailySubGoal: 10,
  dailySubCurrent: 0,
  dailySubLastReset: '',
  subGoalsX: 0,
  subGoalsY: 0,
  subGoalsScale: 1.0,
  subGoalsStyle: 'default',
  subGoalsFont: 'default',
  subGoalsShowStroke: true,
  subGoalsShowBackground: true,
  seAutoSyncTotals: false,
  twitchToken: '',
  twitchBroadcasterId: '',
  twitchUsername: '',
  combineDateTimeWithLocation: false,
  obsWebsocketUrl: 'ws://127.0.0.1:4455',
  obsWebsocketPort: 4455,
  obsWebsocketPassword: '',
  obsAutoBackupEnabled: true,
  obsAutoBackupIntervalHours: 24,
  obsSceneSwitchSignal: null,
  obsSourceToggleSignal: null,
  obsSourceRemoveSignal: null,
  obsAutoSwitchSceneToggle: false,
  obsOfflineSceneName: 'offline',
  obsLiveSceneName: 'live',
  obsRefreshSceneName: 'refresh',
  obsLowSceneName: 'low',
  obsStartingSceneName: 'starting',
  obsEndingSceneName: 'ending',
  obsPrivacySceneName: 'privacy',
  obsLowBitrateThreshold: 1100,
  obsRecoveryBitrateThreshold: 2000,
  obsOfflineBitrateThreshold: 400,
  obsLowBitrateTriggerEnabled: true,
  obsOfflineBitrateTriggerEnabled: true,
  obsSwitchDelaySeconds: 3,
  obsRecoveryDelaySeconds: 5,
  obsOfflineDelaySeconds: 5,
  obsRetryAttempts: 3,
  obsMuteOnLowBitrate: false,
  obsCommandsPublicEnabled: true,
  obsCommandsModEnabled: true,
  obsLowBitrateMessage: 'WEAK SIGNAL • PLEASE STAND BY',
  obsLowBitrateShowStats: true,
  noalbsServerType: 'auto',
  rttTriggerEnabled: true,
  obsRttThreshold: 2500,
  obsRttLowTriggerEnabled: true,
  obsRttOfflineThreshold: 3500,
  obsRttOfflineTriggerEnabled: true,
  obsRttRecoveryThreshold: 1500,
  obsCommandPrefix: '!',
  obsBotLanguage: 'English',
  obsReplyMode: 'Reply',
  obsChatAlertsEnabled: true,
  obsSwitchOnlyWhileStreaming: true,
  obsInstantRecovery: true,
  obsChecksBeforeSwitching: 5,
  obsStartingSceneOnGoLive: true,
  obsStartingSceneCheckSeconds: 60,
  obsStartingSceneMinDelaySeconds: 0,
  obsEndingSceneOnStreamStop: false,
  obsEndingChatMessageEnabled: false,
  obsEndingChatMessage: 'Thanks for watching everyone! Stream is now ending. See you next time! ❤️',
  obsAutoStopStreamOnRaid: false,
  twitchBotToken: '',
  twitchBotUserId: '',
  twitchBotUsername: '',
  twitchUseCustomBot: false,
  kickChannelName: '',
  kickAlertsEnabled: true,
  twitchAlertsEnabled: true,
  noalbsCommandsList: DEFAULT_NOALBS_COMMANDS,
  obsAutoSwitchDebugger: false,
  obsTelemetryEnabled: false,
  obsTelemetryInterval: 45,
  enableResourceOptimization: true,
  bitratePollIntervalLive: 3000,
  bitratePollIntervalOffline: 6000,
  bitrateCacheTtlMs: 5000,
  saveDebounceDelay: 300,
  customLocationDebounceDelay: 1000,
  twitchSyncInterval: 60,
  weatherUpdateInterval: 5,
  bitrateUpdateInterval: 10,
  settingsPollingInterval: 30,
  autoSwitchPollInterval: 10,
  mapMinIntervalSlow: 20,
  mapMinIntervalMed: 10,
  mapMinIntervalFast: 6,
  gpsFreshnessTimeout: 15,
  gpsStaleTimeout: 10,
  minimapHideDelay: 10,
  speedHideDelay: 10,
  minimapSpeedGracePeriod: 60,
  rtirlPullKey: process.env.NEXT_PUBLIC_RTIRL_PULL_KEY || '',
  locationIqKey: process.env.NEXT_PUBLIC_LOCATIONIQ_KEY || '',
  openWeatherKey: process.env.NEXT_PUBLIC_OPENWEATHERMAP_KEY || '',
  pulsoidToken: process.env.NEXT_PUBLIC_PULSOID_TOKEN || '',
  twitchClientId: process.env.NEXT_PUBLIC_TWITCH_CLIENT_ID || 'xjl7wqa2c3pyrb7u1d9wyzp6xlyyiw',
  discordPicWebhookUrl: '',
  picCommandEnabled: true,
  picPointsEnabled: true,
  picPointsCost: 200,
  picCooldownSeconds: 15,
  picShowOnOverlay: true,
  picChatAlertEnabled: true,
  picCustomMessage: '',
  discordClipWebhookUrl: '',
  clipCommandEnabled: true,
  clipSourceMode: 'twitch',
  clipPointsEnabled: true,
  clipPointsCost: 300,
  clipCooldownSeconds: 180,
  clipDefaultDuration: 60,
  clipMaxDuration: 60,
  clipMinDuration: 10,
  clipShowOnOverlay: true,
  clipChatAlertEnabled: true,
  clipCustomMessage: '',
  clipDiscordEnabled: true,
  clipDiscordDeliveryMode: 'video_auto',
  clipAllowCustomTitle: true,
  youtubeTitleSyncEnabled: false,
  youtubeConnected: false,
  youtubeHasClientConfig: false,
  youtubeChannelId: '',
  youtubeChannelTitle: '',
  youtubeLastSyncedTitle: '',
  youtubeLastSyncedBroadcastId: '',
  youtubeLastSyncedAt: 0,
  youtubeLastSyncStatus: '',
  youtubeTitleReplacements: [],
  youtubeTitleCaseMode: 'title_case',
  youtubeStripMentionsAndCommands: true,
  youtubeAutoScheduleOnEnd: false,
  youtubeSchedulePrivacy: 'public',
  youtubeScheduleLatency: 'low',
  youtubeScheduleStreamId: '',
  youtubeScheduleDescription: '',
  youtubeAutoEndOnObsStop: false,
  youtubeAutoEndGraceSeconds: 15,
  youtubeLastKnownLiveBroadcastId: '',
  youtubeLastAutoScheduledFromBroadcastId: '',
  showCountdown: false,
  countdownTitle: 'SUBATHON',
  countdownStartSeconds: 3600,
  countdownIsRunning: false,
  countdownEndTimestamp: null,
  countdownPausedRemainingMs: 3600000,
  countdownStateUpdatedAt: 0,
  countdownAddOnSub: true,
  countdownSubSeconds: 60,
  countdownAddOnDonation: true,
  countdownDonoRateMode: 'per_dollar',
  countdownDonoSeconds: 30,
  countdownDonoMinAmount: 1,
  countdownDesign: 'glass',
  countdownColor: 'cyan',
  countdownPosition: 'top-center',
  countdownShowBackground: true,
  countdownScale: 1.0,
  countdownX: 0,
  countdownY: 0,
  countdownLastAddEvent: null,
};

// Valid settings schema for validation
// Note: 'todos', 'urls', 'donationGoals', 'shoutout', 'obsStreamCommandSignal', 'obsSceneSwitchSignal', 'obsSourceToggleSignal', 'obsSourceRemoveSignal', 'noalbsCommandsList', 'countdownLastAddEvent', and 'youtubeTitleReplacements' are handled separately in the validator as they are objects/arrays
export const SETTINGS_CONFIG: Record<Exclude<keyof OverlaySettings, 'todos' | 'urls' | 'donationGoals' | 'shoutout' | 'obsStreamCommandSignal' | 'obsSceneSwitchSignal' | 'obsSourceToggleSignal' | 'obsSourceRemoveSignal' | 'noalbsCommandsList' | 'countdownLastAddEvent' | 'youtubeTitleReplacements'>, 'boolean' | 'string' | 'number'> = {
  shoutoutAnnouncementTemplate: 'string',
  shoutoutX: 'number',
  shoutoutY: 'number',
  shoutoutScale: 'number',
  shoutoutDuration: 'number',
  shoutoutPermBroadcaster: 'boolean',
  shoutoutPermMods: 'boolean',
  shoutoutPermVips: 'boolean',
  shoutoutPermEveryone: 'boolean',
  locationDisplay: 'string',
  customLocation: 'string',
  showCountryName: 'boolean',
  showWeather: 'boolean',
  showWeatherWarnings: 'boolean',
  weatherWarningSensitivity: 'string',
  weatherWarningPreview: 'boolean',
  weatherScale: 'number',
  showTimeWeatherLocation: 'boolean',
  weatherConditionDisplay: 'string',
  temperatureUnit: 'string',
  showTime: 'boolean',
  showDate: 'boolean',
  showMinimap: 'boolean',
  minimapSpeedBased: 'boolean',
  mapZoomLevel: 'string',
  customMapZoom: 'number',
  altitudeDisplay: 'string',
  speedDisplay: 'string',
  showTodoList: 'boolean',
  showUrls: 'boolean',
  swapLocationTimePositions: 'boolean',
  minimapScale: 'number',
  showBackground: 'boolean',
  mapStyle: 'string',
  mapFormat: 'string',
  mapShowSpeed: 'boolean',
  mapShowTime: 'boolean',
  mapShowAltitude: 'boolean',
  mapShowCoords: 'boolean',
  mapShowLocation: 'boolean',
  mapShowHeading: 'boolean',
  mapShowStatus: 'boolean',
  mapShowTrail: 'boolean',
  mapShowHud: 'boolean',
  mapShowControls: 'boolean',
  mapPitch: 'number',
  mapZoom: 'number',
  mapUiScale: 'number',
  bitrateDisplay: 'string',
  bitrateAnchor: 'string',
  showLowBitrateAlert: 'boolean',
  showBitrateWarnings: 'boolean',
  globalFont: 'string',
  globalTheme: 'string',
  lowBitrateThreshold: 'number',
  criticalBitrateThreshold: 'number',
  lowBitrateAlertScale: 'number',
  lowBitrateAlertX: 'number',
  lowBitrateAlertY: 'number',
  lowBitrateAlertFont: 'string',
  lowBitrateAlertText: 'string',
  criticalBitrateAlertText: 'string',
  todoListPosition: 'string',
  todoTitle: 'string',
  todoTitleScale: 'number',
  todoChallengeSubsLabel: 'string',
  todoDailySubsLabel: 'string',
  todoTotalSubsLabel: 'string',
  todoX: 'number',
  todoY: 'number',
  todoScale: 'number',
  todoShowBackground: 'boolean',
  showCalorieTracker: 'boolean',
  calorieGoal: 'number',
  calorieTrackerScale: 'number',
  calorieTrackerX: 'number',
  calorieTrackerY: 'number',
  showDistanceTracker: 'boolean',
  distanceCurrent: 'number',
  distanceGoal: 'number',
  distanceUnit: 'string',
  distanceTitle: 'string',
  distanceIcon: 'string',
  distanceAutoGps: 'boolean',
  distanceColor: 'string',
  distanceStyle: 'string',
  distanceFont: 'string',
  distanceShowCurrentLocation: 'boolean',
  distanceShowRemaining: 'boolean',
  distanceResetTimestamp: 'number',
  distanceX: 'number',
  distanceY: 'number',
  distanceScale: 'number',
  distanceMode: 'string',
  destinationLat: 'number',
  destinationLon: 'number',
  destinationName: 'string',
  startLat: 'number',
  startLon: 'number',
  autoSetStartOnGps: 'boolean',
  isTestingFill: 'boolean',
  testFillProgress: 'number',
  minimapX: 'number',
  minimapY: 'number',
  minimapPosition: 'string',
  minimapShape: 'string',
  showSocials: 'boolean',
  socialName: 'string',
  socialKickEnabled: 'boolean',
  socialTwitchEnabled: 'boolean',
  socialXEnabled: 'boolean',
  socialYoutubeEnabled: 'boolean',
  socialInstagramEnabled: 'boolean',
  socialTiktokEnabled: 'boolean',
  socialPosition: 'string',
  socialX: 'number',
  socialY: 'number',
  socialScale: 'number',
  socialTextTheme: 'string',
  socialShowBackground: 'boolean',
  socialFontFamily: 'string',
  socialLoopAnimation: 'boolean',
  socialLoopShowDuration: 'number',
  socialLoopHideDuration: 'number',
  showDonationGoals: 'boolean',
  donationGoalsX: 'number',
  donationGoalsY: 'number',
  donationGoalsScale: 'number',
  donoShowBackground: 'boolean',
  donoGoalText: 'string',
  streamElementsEnabled: 'boolean',
  streamElementsToken: 'string',
  belaboxUrl: 'string',
  belaboxPublisherKey: 'string',
  bitrateSourceMode: 'string',
  ristStatsUrl: 'string',
  ristStreamName: 'string',
  ristObsSourceName: 'string',
  ristMultipath: 'boolean',
  twitchRevenueSplit: 'number',
  donationGoalsDuration: 'number',
  timeWeatherLocationScale: 'number',
  totalTipGoal: 'number',
  totalTipCurrent: 'number',
  dailyTipGoal: 'number',
  dailyTipCurrent: 'number',
  dailyTipLastReset: 'string',
  showSubGoals: 'boolean',
  showTotalSubGoal: 'boolean',
  showDailySubGoal: 'boolean',
  totalSubGoal: 'number',
  totalSubCurrent: 'number',
  dailySubGoal: 'number',
  dailySubCurrent: 'number',
  dailySubLastReset: 'string',
  subGoalsX: 'number',
  subGoalsY: 'number',
  subGoalsScale: 'number',
  subGoalsStyle: 'string',
  subGoalsFont: 'string',
  subGoalsShowStroke: 'boolean',
  subGoalsShowBackground: 'boolean',
  seAutoSyncTotals: 'boolean',
  twitchClientId: 'string',
  twitchToken: 'string',
  twitchBroadcasterId: 'string',
  twitchUsername: 'string',
  combineDateTimeWithLocation: 'boolean',
  obsWebsocketUrl: 'string',
  obsWebsocketPort: 'number',
  obsWebsocketPassword: 'string',
  obsAutoBackupEnabled: 'boolean',
  obsAutoBackupIntervalHours: 'number',
  obsAutoSwitchSceneToggle: 'boolean',
  obsOfflineSceneName: 'string',
  obsLiveSceneName: 'string',
  obsRefreshSceneName: 'string',
  obsLowSceneName: 'string',
  obsStartingSceneName: 'string',
  obsEndingSceneName: 'string',
  obsPrivacySceneName: 'string',
  obsLowBitrateThreshold: 'number',
  obsRecoveryBitrateThreshold: 'number',
  obsOfflineBitrateThreshold: 'number',
  obsLowBitrateTriggerEnabled: 'boolean',
  obsOfflineBitrateTriggerEnabled: 'boolean',
  obsRttThreshold: 'number',
  obsRttLowTriggerEnabled: 'boolean',
  obsRttOfflineThreshold: 'number',
  obsRttOfflineTriggerEnabled: 'boolean',
  obsSwitchDelaySeconds: 'number',
  obsRecoveryDelaySeconds: 'number',
  obsOfflineDelaySeconds: 'number',
  obsRetryAttempts: 'number',
  obsMuteOnLowBitrate: 'boolean',
  obsCommandsPublicEnabled: 'boolean',
  obsCommandsModEnabled: 'boolean',
  obsLowBitrateMessage: 'string',
  obsLowBitrateShowStats: 'boolean',
  noalbsServerType: 'string',
  rttTriggerEnabled: 'boolean',
  obsRttRecoveryThreshold: 'number',
  obsCommandPrefix: 'string',
  obsBotLanguage: 'string',
  obsReplyMode: 'string',
  obsChatAlertsEnabled: 'boolean',
  obsSwitchOnlyWhileStreaming: 'boolean',
  obsInstantRecovery: 'boolean',
  obsChecksBeforeSwitching: 'number',
  obsStartingSceneOnGoLive: 'boolean',
  obsStartingSceneCheckSeconds: 'number',
  obsStartingSceneMinDelaySeconds: 'number',
  obsEndingSceneOnStreamStop: 'boolean',
  obsEndingChatMessageEnabled: 'boolean',
  obsEndingChatMessage: 'string',
  obsAutoStopStreamOnRaid: 'boolean',
  twitchBotToken: 'string',
  twitchBotUserId: 'string',
  twitchBotUsername: 'string',
  twitchUseCustomBot: 'boolean',
  kickChannelName: 'string',
  kickAlertsEnabled: 'boolean',
  twitchAlertsEnabled: 'boolean',
  obsAutoSwitchDebugger: 'boolean',
  obsStreamCommandsEnabled: 'boolean',
  obsTelemetryEnabled: 'boolean',
  obsTelemetryInterval: 'number',
  enableResourceOptimization: 'boolean',
  bitratePollIntervalLive: 'number',
  bitratePollIntervalOffline: 'number',
  bitrateCacheTtlMs: 'number',
  saveDebounceDelay: 'number',
  customLocationDebounceDelay: 'number',
  twitchSyncInterval: 'number',
  weatherUpdateInterval: 'number',
  bitrateUpdateInterval: 'number',
  settingsPollingInterval: 'number',
  autoSwitchPollInterval: 'number',
  mapMinIntervalSlow: 'number',
  mapMinIntervalMed: 'number',
  mapMinIntervalFast: 'number',
  gpsFreshnessTimeout: 'number',
  gpsStaleTimeout: 'number',
  minimapHideDelay: 'number',
  speedHideDelay: 'number',
  minimapSpeedGracePeriod: 'number',
  overlayFadeTimeout: 'number',
  rtirlPullKey: 'string',
  locationIqKey: 'string',
  openWeatherKey: 'string',
  pulsoidToken: 'string',
  discordPicWebhookUrl: 'string',
  picCommandEnabled: 'boolean',
  picPointsEnabled: 'boolean',
  picPointsCost: 'number',
  picCooldownSeconds: 'number',
  picShowOnOverlay: 'boolean',
  picChatAlertEnabled: 'boolean',
  picCustomMessage: 'string',
  discordClipWebhookUrl: 'string',
  clipCommandEnabled: 'boolean',
  clipSourceMode: 'string',
  clipPointsEnabled: 'boolean',
  clipPointsCost: 'number',
  clipCooldownSeconds: 'number',
  clipDefaultDuration: 'number',
  clipMaxDuration: 'number',
  clipMinDuration: 'number',
  clipShowOnOverlay: 'boolean',
  clipChatAlertEnabled: 'boolean',
  clipCustomMessage: 'string',
  clipDiscordEnabled: 'boolean',
  clipDiscordDeliveryMode: 'string',
  clipAllowCustomTitle: 'boolean',
  youtubeTitleSyncEnabled: 'boolean',
  youtubeConnected: 'boolean',
  youtubeHasClientConfig: 'boolean',
  youtubeChannelId: 'string',
  youtubeChannelTitle: 'string',
  youtubeLastSyncedTitle: 'string',
  youtubeLastSyncedBroadcastId: 'string',
  youtubeLastSyncedAt: 'number',
  youtubeLastSyncStatus: 'string',
  youtubeTitleCaseMode: 'string',
  youtubeStripMentionsAndCommands: 'boolean',
  youtubeAutoScheduleOnEnd: 'boolean',
  youtubeSchedulePrivacy: 'string',
  youtubeScheduleLatency: 'string',
  youtubeScheduleStreamId: 'string',
  youtubeScheduleDescription: 'string',
  youtubeAutoEndOnObsStop: 'boolean',
  youtubeAutoEndGraceSeconds: 'number',
  youtubeLastKnownLiveBroadcastId: 'string',
  youtubeLastAutoScheduledFromBroadcastId: 'string',
  showCountdown: 'boolean',
  countdownTitle: 'string',
  countdownStartSeconds: 'number',
  countdownIsRunning: 'boolean',
  countdownEndTimestamp: 'number',
  countdownPausedRemainingMs: 'number',
  countdownStateUpdatedAt: 'number',
  countdownAddOnSub: 'boolean',
  countdownSubSeconds: 'number',
  countdownAddOnDonation: 'boolean',
  countdownDonoRateMode: 'string',
  countdownDonoSeconds: 'number',
  countdownDonoMinAmount: 'number',
  countdownDesign: 'string',
  countdownColor: 'string',
  countdownPosition: 'string',
  countdownShowBackground: 'boolean',
  countdownScale: 'number',
  countdownX: 'number',
  countdownY: 'number',
};

// SSE message types
export interface SettingsUpdateMessage {
  type: 'settings_update';
  timestamp: number;
  // All OverlaySettings properties will be spread here
}

export interface HeartbeatMessage {
  type: 'heartbeat';
  timestamp: number;
}

export type SSEMessage = SettingsUpdateMessage | HeartbeatMessage; 