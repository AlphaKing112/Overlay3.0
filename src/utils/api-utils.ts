import {
  checkRateLimit
} from './rate-limiting';
import { type LocationData } from './location-utils';
import { ApiLogger } from '@/lib/logger';
import {
  isValidApiKey
} from './fallback-utils';
import {
  recordApiSuccess,
  recordApiFailure,
  canUseApi
} from './api-health';





// === ⏱️ API CONFIGURATION ===
const API_CONFIG = {
  TIMEOUT: 15000, // Increased to 15 seconds default
  RETRY_ATTEMPTS: 1, // Reduced retries for bitrate to prevent stack up
  RETRY_DELAY: 1000, // 1 second base delay
  MAX_RETRY_DELAY: 10000, // 10 seconds max delay
} as const;

// === 🧠 CACHING REMOVED ===
// Caching system removed to prevent stale data issues

// === 🔄 RETRY UTILITY ===
async function fetchWithRetry(
  url: string,
  options: RequestInit & { timeout?: number } = {},
  retries: number = API_CONFIG.RETRY_ATTEMPTS
): Promise<Response> {
  const timeoutLimit = options.timeout || API_CONFIG.TIMEOUT;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    console.debug(`[fetchWithRetry] Aborting request to ${url} after ${timeoutLimit}ms`);
    controller.abort();
  }, timeoutLimit);

  try {
    console.debug(`[fetchWithRetry] Fetching: ${url} (Timeout: ${timeoutLimit}ms)`);
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    console.debug(`[fetchWithRetry] Success: ${url} (${response.status})`);
    return response;
  } catch (error) {
    clearTimeout(timeoutId);

    const isAbort = error instanceof Error && error.name === 'AbortError';
    if (isAbort) {
      console.warn(`[fetchWithRetry] Request timed out: ${url}`);
    } else {
      console.warn(`[fetchWithRetry] Network error: ${url}`, error);
    }

    if (retries > 0 && isAbort) {
      const attempt = API_CONFIG.RETRY_ATTEMPTS - retries + 1;
      const backoffDelay = Math.min(
        API_CONFIG.RETRY_DELAY * Math.pow(2, attempt - 1),
        API_CONFIG.MAX_RETRY_DELAY
      );

      ApiLogger.warn('fetch', `Request timeout, retrying in ${backoffDelay}ms... (${retries} attempts left)`);
      await new Promise(resolve => setTimeout(resolve, backoffDelay));
      return fetchWithRetry(url, options, retries - 1);
    }

    throw error;
  }
}

// === 🌤️ WEATHER TYPES ===
export interface WeatherAlertItem {
  event: string;
  severity: 'extreme' | 'severe' | 'moderate' | 'minor';
  source?: 'nws' | 'condition' | 'wind' | 'visibility' | 'temperature';
  detail?: string;
}

export interface WeatherData {
  temp: number; // actual temperature
  desc: string;
  id?: number; // OpenWeatherMap condition code for warnings
  feelsLike?: number; // "feels like" temperature for heat warnings
  windSpeedMs?: number; // wind speed in m/s
  windGustMs?: number; // wind gust in m/s
  visibilityM?: number; // visibility in meters
  humidity?: number; // relative humidity %
  alerts?: WeatherAlertItem[]; // Official active weather alerts (US NWS)
}

export interface WeatherTimezoneResponse {
  weather: WeatherData | null;
  timezone: string | null;
  sunriseSunset?: SunriseSunsetData | null;
}

export interface SunriseSunsetData {
  sunrise: string; // HH:MM:SS format
  sunset: string;  // HH:MM:SS format
  dayLength: string; // HH:MM:SS format
}

// === 📍 LOCATION API (LocationIQ) ===

/**
 * Fetches location name from coordinates using LocationIQ API
 * Optimized for English street names globally (including Japan)
 * Includes caching to reduce API calls and respect daily limits
 */
export interface LocationIQResult {
  location: LocationData | null;
  was404: boolean; // True if LocationIQ returned 404 (no address found - likely on water)
}

export async function fetchLocationFromLocationIQ(
  lat: number,
  lon: number,
  apiKey: string
): Promise<LocationIQResult> {
  // Check API health before attempting call
  if (!canUseApi('locationiq')) {
    ApiLogger.warn('locationiq', 'API is currently unavailable, using fallback');
    return { location: null, was404: false }; // Will trigger fallback in calling code
  }

  if (!isValidApiKey(apiKey)) {
    const error = 'Invalid or missing API key';
    ApiLogger.warn('locationiq', error);
    recordApiFailure('locationiq', error);
    return { location: null, was404: false };
  }

  // Rate limiting is checked in overlay/page.tsx before calling this function
  // Don't check again here to avoid double-checking and race conditions

  try {
    ApiLogger.info('locationiq', 'Fetching location data', {
      lat,
      lon
    });

    // Add cache busting timestamp to prevent browser caching
    const timestamp = Date.now();
    const response = await fetchWithRetry(
      `https://us1.locationiq.com/v1/reverse.php?key=${apiKey}&lat=${lat}&lon=${lon}&format=json&accept-language=en&_t=${timestamp}`
    );

    if (!response.ok) {
      let error: string;
      let isRateLimited = false;

      if (response.status === 429) {
        error = 'Rate limit exceeded';
        isRateLimited = true;
        ApiLogger.info('locationiq', 'Rate limit exceeded - fallback will be used', {
          status: response.status,
          message: 'Rate limit exceeded - fallback will be used'
        });
      } else if (response.status === 402) {
        error = 'Daily API limit reached';
        ApiLogger.warn('locationiq', 'Daily API limit reached', {
          message: 'LocationIQ daily limit exceeded. Consider upgrading plan or wait until tomorrow.'
        });
      } else if (response.status === 401) {
        error = 'Invalid API key';
        ApiLogger.warn('locationiq', 'Invalid API key');
      } else if (response.status === 404) {
        error = 'Location not found (likely at sea or remote area)';
        ApiLogger.info('locationiq', 'No reverse geocode available - using coordinate fallback', {
          status: 404,
          lat,
          lon
        });
        recordApiFailure('locationiq', error, isRateLimited);
        return { location: null, was404: true }; // 404 means likely on water
      } else {
        error = `HTTP ${response.status}: ${response.statusText}`;
        ApiLogger.error('locationiq', error);
      }

      recordApiFailure('locationiq', error, isRateLimited);
      return { location: null, was404: false }; // Other errors are not 404
    }

    const data = await response.json();

    if (data.error) {
      throw new Error(`LocationIQ Error: ${data.error}`);
    }

    if (data.address) {
      // Parse address components with better city prioritization
      // Try to get the most recognizable city name, not just the smallest administrative unit
      // NOTE: Do NOT use suburb as fallback - it's a neighborhood field, not a city field
      // This ensures City mode shows actual city names (e.g., "Austin") not neighborhoods (e.g., "Downtown")
      const city = data.address.city ||
        data.address.municipality ||  // Municipality is often the actual city
        data.address.town;            // Town is usually a proper city
      // Suburb is NOT used here - it's stored separately and handled by precision logic

      // State/province/region level - do NOT include county here as it's a separate administrative level
      // County is stored separately and handled by precision logic
      const state = data.address.province ||  // Japanese prefectures are in 'province' field
        data.address.state ||
        data.address.region;

      // Normalize location names to English
      // LocationIQ API uses accept-language=en, but we normalize as a fallback
      const normalizeToEnglish = (name: string | undefined): string | undefined => {
        if (!name) return name;
        // Common non-English to English mappings for known cases
        const englishMappings: Record<string, string> = {
          // Japanese prefectures (common romanizations)
          'tokyo-to': 'Tokyo',
          'osaka-fu': 'Osaka',
          'kyoto-fu': 'Kyoto',
          // Add more mappings as needed
        };
        const lowerName = name.toLowerCase().trim();
        return englishMappings[lowerName] || name;
      };

      const result: LocationData = {
        city: normalizeToEnglish(city) || city,
        state: normalizeToEnglish(state) || state,
        country: normalizeToEnglish(data.address.country) || data.address.country,
        countryCode: data.address.country_code ? data.address.country_code.toLowerCase() : '',
        timezone: data.address.timezone,
        // Store the raw address components for better city detection (normalized)
        town: normalizeToEnglish(data.address.town) || data.address.town,
        municipality: normalizeToEnglish(data.address.municipality) || data.address.municipality,
        suburb: normalizeToEnglish(data.address.suburb) || data.address.suburb,
        neighbourhood: normalizeToEnglish(data.address.neighbourhood) || data.address.neighbourhood, // British spelling from LocationIQ
        quarter: normalizeToEnglish(data.address.quarter) || data.address.quarter,
        province: normalizeToEnglish(data.address.province) || data.address.province,
        region: normalizeToEnglish(data.address.region) || data.address.region,
        county: normalizeToEnglish(data.address.county) || data.address.county,
        house_number: data.address.house_number,
        road: data.address.road,
        postcode: data.address.postcode,
      };

      ApiLogger.info('locationiq', 'Location data received', result);

      // Record successful API call
      recordApiSuccess('locationiq');

      // Validate the result before returning
      if (!result.city && !result.state && !result.country) {
        ApiLogger.warn('locationiq', 'LocationIQ returned incomplete result - missing city, state, and country', {
          availableFields: {
            neighbourhood: result.neighbourhood,
            suburb: result.suburb,
            town: result.town,
            municipality: result.municipality
          }
        });
        return { location: null, was404: false };
      }

      // Debug: Log the raw API response to see what fields are actually available
      ApiLogger.info('locationiq', 'Raw API response address fields', {
        house_number: data.address.house_number,
        road: data.address.road,
        neighbourhood: data.address.neighbourhood,
        suburb: data.address.suburb,
        town: data.address.town,
        municipality: data.address.municipality,
        city: data.address.city,
        county: data.address.county,
        state: data.address.state,
        province: data.address.province,
        region: data.address.region,
        postcode: data.address.postcode,
        country: data.address.country,
        timezone: data.address.timezone,
        fullAddress: data.address
      });

      return { location: result, was404: false };
    }

    throw new Error('No address data in response');

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    ApiLogger.error('locationiq', 'Failed to fetch location', error);
    recordApiFailure('locationiq', errorMessage);
    return { location: null, was404: false };
  }
}


// === 🌤️ WEATHER API (OpenWeatherMap) ===

/**
 * Fetches weather, timezone, and sunrise/sunset data from OpenWeatherMap API
 * Includes sunrise/sunset times for accurate day/night detection
 */
function isWithinUSWeatherBounds(lat: number, lon: number): boolean {
  // Continental US
  if (lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66) return true;
  // Alaska
  if (lat >= 51 && lat <= 72 && lon >= -172 && lon <= -129) return true;
  // Hawaii
  if (lat >= 18 && lat <= 23 && lon >= -161 && lon <= -154) return true;
  // Puerto Rico & USVI
  if (lat >= 17 && lat <= 19 && lon >= -68 && lon <= -64) return true;
  return false;
}

async function fetchNWSActiveAlerts(lat: number, lon: number): Promise<WeatherAlertItem[]> {
  if (!isWithinUSWeatherBounds(lat, lon)) {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2500);
    const response = await fetch(
      `https://api.weather.gov/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}&status=actual`,
      {
        headers: { Accept: 'application/geo+json' },
        signal: controller.signal,
      }
    );
    clearTimeout(timeoutId);

    if (!response.ok) return [];
    const data = await response.json();
    const features = Array.isArray(data?.features) ? data.features : [];
    const nowMs = Date.now();
    const seen = new Set<string>();
    const parsed: WeatherAlertItem[] = [];

    for (const feature of features) {
      const props = feature?.properties;
      if (!props || typeof props.event !== 'string') continue;

      const endStr = props.ends || props.expires;
      if (typeof endStr === 'string') {
        const endMs = Date.parse(endStr);
        if (!Number.isNaN(endMs) && endMs <= nowMs) continue;
      }

      const key = props.event.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const rawSev = typeof props.severity === 'string' ? props.severity.toLowerCase() : '';
      const severity: WeatherAlertItem['severity'] =
        rawSev === 'extreme' ? 'extreme' :
        rawSev === 'severe' ? 'severe' :
        rawSev === 'moderate' ? 'moderate' : 'minor';

      let detail = 'NWS';
      if (typeof props.ends === 'string' || typeof props.expires === 'string') {
        const endDate = new Date(props.ends || props.expires);
        if (!Number.isNaN(endDate.getTime())) {
          const shortTime = endDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
          detail = `TIL ${shortTime.replace(':00 ', ' ')}`;
        }
      }

      parsed.push({
        event: props.event.trim(),
        severity,
        source: 'nws',
        detail,
      });
    }

    const order: Record<WeatherAlertItem['severity'], number> = {
      extreme: 4,
      severe: 3,
      moderate: 2,
      minor: 1,
    };

    return parsed.sort((a, b) => order[b.severity] - order[a.severity]).slice(0, 3);
  } catch {
    return [];
  }
}

export async function fetchWeatherAndTimezoneFromOpenWeatherMap(
  lat: number,
  lon: number,
  apiKey: string
): Promise<WeatherTimezoneResponse | null> {
  // Check API health before attempting call
  if (!canUseApi('openweathermap')) {
    ApiLogger.warn('openweathermap', 'API is currently unavailable, using fallback');
    return null; // Will trigger fallback in calling code
  }

  if (!isValidApiKey(apiKey)) {
    const error = 'Invalid or missing API key';
    ApiLogger.warn('openweathermap', error);
    recordApiFailure('openweathermap', error);
    return null;
  }

  // Rate limiting is checked in overlay/page.tsx before calling this function
  // Don't check again here to avoid double-checking and race conditions

  try {
    ApiLogger.info('openweathermap', 'Fetching weather, timezone, and sunrise/sunset data', { lat, lon });

    const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${apiKey}&units=metric`;

    const [response, nwsAlerts] = await Promise.all([
      fetchWithRetry(url),
      fetchNWSActiveAlerts(lat, lon),
    ]);

    if (!response.ok) {
      let error: string;
      let isRateLimited = false;

      if (response.status === 429) {
        error = 'Rate limit exceeded';
        isRateLimited = true;
      } else if (response.status === 401) {
        error = 'Invalid API key';
      } else if (response.status === 404) {
        error = 'Location not found';
      } else {
        error = `HTTP ${response.status}: ${response.statusText}`;
      }

      recordApiFailure('openweathermap', error, isRateLimited);
      throw new Error(error);
    }

    const data = await response.json();

    if (data.cod !== 200) {
      const error = `OpenWeatherMap Error: ${data.message || 'Unknown error'}`;
      recordApiFailure('openweathermap', error);
      throw new Error(error);
    }

    let weather: WeatherData | null = null;
    let timezone: string | null = null;
    let sunriseSunset: SunriseSunsetData | null = null;

    // Extract weather data
    // Use actual temperature as primary, fallback to feels_like if missing
    if (data.main && typeof data.main.temp === 'number' && data.weather && data.weather[0]) {
      weather = {
        temp: Math.round(data.main.temp), // Use actual temperature
        desc: data.weather[0].description || 'unknown',
        id: data.weather[0].id,
        feelsLike: typeof data.main.feels_like === 'number' ? Math.round(data.main.feels_like) : undefined,
        windSpeedMs: typeof data.wind?.speed === 'number' ? data.wind.speed : undefined,
        windGustMs: typeof data.wind?.gust === 'number' ? data.wind.gust : undefined,
        visibilityM: typeof data.visibility === 'number' ? data.visibility : undefined,
        humidity: typeof data.main?.humidity === 'number' ? data.main.humidity : undefined,
        ...(nwsAlerts.length > 0 ? { alerts: nwsAlerts } : {}),
      };

      ApiLogger.info('openweathermap', 'Weather data received', weather);
    } else if (data.main && typeof data.main.feels_like === 'number' && data.weather && data.weather[0]) {
      // Fallback to feels_like if regular temp is not available
      weather = {
        temp: Math.round(data.main.feels_like),
        desc: data.weather[0].description || 'unknown',
        id: data.weather[0].id,
        feelsLike: Math.round(data.main.feels_like),
        windSpeedMs: typeof data.wind?.speed === 'number' ? data.wind.speed : undefined,
        windGustMs: typeof data.wind?.gust === 'number' ? data.wind.gust : undefined,
        visibilityM: typeof data.visibility === 'number' ? data.visibility : undefined,
        humidity: typeof data.main?.humidity === 'number' ? data.main.humidity : undefined,
        ...(nwsAlerts.length > 0 ? { alerts: nwsAlerts } : {}),
      };

      ApiLogger.info('openweathermap', 'Weather data received (using feels_like as regular temp unavailable)', weather);
    }

    // Extract timezone data
    // NOTE: OpenWeatherMap only provides a numeric offset (seconds), not an IANA timezone name
    // LocationIQ provides the actual IANA timezone name and is preferred
    // This is a simplified fallback mapping - LocationIQ should handle most cases accurately
    if (data.timezone && typeof data.timezone === 'number') {
      // Convert timezone offset to hours
      const offsetHours = Math.round(data.timezone / 3600);

      // Simple offset-to-timezone mapping (fallback only)
      // This is approximate - same offset can map to different timezones (e.g., -4 could be Eastern or Central with DST)
      // LocationIQ provides accurate IANA timezone names and should be used when available
      const timezoneMap: Record<number, string> = {
        9: 'Asia/Tokyo',
        8: 'Asia/Shanghai',
        7: 'Asia/Bangkok',
        6: 'Asia/Dhaka',
        5: 'Asia/Karachi',
        4: 'Asia/Dubai',
        3: 'Europe/Moscow',
        2: 'Europe/Athens',
        1: 'Europe/Paris',
        0: 'UTC',
        [-1]: 'Atlantic/Azores',
        [-2]: 'Atlantic/South_Georgia',
        [-3]: 'America/Sao_Paulo',
        [-4]: 'America/New_York', // Eastern Time (EDT) - approximate, LocationIQ preferred
        [-5]: 'America/Chicago', // Default fallback - will be refined by coordinates for US
        [-6]: 'America/Chicago', // Central Time (CST) - approximate, LocationIQ preferred
        [-7]: 'America/Denver', // Mountain Time - approximate, LocationIQ preferred
        [-8]: 'America/Los_Angeles', // Pacific Time - approximate, LocationIQ preferred
        [-9]: 'Pacific/Gambier',
        [-10]: 'Pacific/Honolulu',
        [-11]: 'Pacific/Midway',
        [-12]: 'Pacific/Baker'
      };

      // Use simple offset mapping as base
      timezone = timezoneMap[offsetHours] || timezoneMap[Math.floor(offsetHours)] || 'UTC';

      // For US locations, refine timezone based on coordinates (when LocationIQ doesn't provide timezone)
      // This handles cases where same offset maps to different US timezones
      if (lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66) {
        // US region - use coordinates to determine correct timezone
        if (offsetHours === -5) {
          // -5 offset can be Eastern Time (EST) or Central Time (CDT)
          // Eastern Time: roughly east of -87° longitude (includes Florida, Georgia, Carolinas, etc.)
          if (lon >= -87) {
            timezone = 'America/New_York'; // Eastern Time (EST)
          } else {
            timezone = 'America/Chicago'; // Central Time (CDT)
          }
        } else if (offsetHours === -4) {
          // -4 offset is Eastern Time (EDT) - covers entire Eastern US
          if (lon >= -87) {
            timezone = 'America/New_York'; // Eastern Time (EDT)
          }
        } else if (offsetHours === -6) {
          // -6 offset is Central Time (CST) - covers central US
          if (lon >= -106 && lon <= -85) {
            timezone = 'America/Chicago'; // Central Time (CST)
          }
        } else if (offsetHours === -7) {
          // -7 offset is Mountain Time (MDT) - covers mountain states
          if (lon >= -124 && lon <= -102) {
            timezone = 'America/Denver'; // Mountain Time
          }
        } else if (offsetHours === -8) {
          // -8 offset is Pacific Time (PST) - covers west coast
          if (lon >= -124 && lon <= -102) {
            timezone = 'America/Los_Angeles'; // Pacific Time
          }
        }
      }

      ApiLogger.info('openweathermap', 'Timezone data received (fallback - LocationIQ preferred)', {
        timezone,
        offsetHours,
        rawOffsetSeconds: data.timezone,
        coordinates: { lat, lon },
        note: 'OpenWeatherMap provides offset only - LocationIQ provides accurate IANA timezone name'
      });
    }

    // Extract sunrise/sunset data
    if (data.sys && data.sys.sunrise && data.sys.sunset) {
      const sunrise = new Date(data.sys.sunrise * 1000);
      const sunset = new Date(data.sys.sunset * 1000);

      sunriseSunset = {
        sunrise: sunrise.toISOString(),
        sunset: sunset.toISOString(),
        dayLength: formatDuration(sunset.getTime() - sunrise.getTime())
      };

      ApiLogger.info('openweathermap', 'Sunrise/sunset data received', sunriseSunset);
    }

    // Record successful API call
    recordApiSuccess('openweathermap');

    const result = { weather, timezone, sunriseSunset };
    return result;

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    ApiLogger.error('openweathermap', 'Failed to fetch weather/timezone/sunrise-sunset', error);
    recordApiFailure('openweathermap', errorMessage);
    return null;
  }
}

// Helper function to format duration in HH:MM:SS format
function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}


/**
 * Fetches bitrate stats from Belabox SRT Live Server (SLS), RIST (local bridge, librist JSON/Prometheus,
 * NOALBS, SRS, MistServer, MediaMTX), or Nginx RTMP stats endpoints.
 */
export interface BitrateStatsData {
  bitrateKbps: number;
  rttMs?: number;
  quality?: number;
  activeLinks?: number;
  nacksPerSec?: number;
  streamName?: string;
  protocol?: 'belabox' | 'rist';
  connected?: boolean;
}

const corsBlockedHosts = new Map<string, number>();
let lastBitrateErrorLogAt = 0;

export function isLocalNetworkUrl(rawUrl: string): boolean {
  try {
    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`;
    const host = new URL(normalized).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local')
    ) {
      return true;
    }
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
      const a = Number(ipv4[1]);
      const b = Number(ipv4[2]);
      if (a === 10 || a === 127) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
      if (a === 169 && b === 254) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`;
    const host = new URL(normalized).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function parsePrometheusMetricsText(rawText: string, streamFilter?: string): BitrateStatsData | null {
  if (!rawText || typeof rawText !== 'string') return null;

  const filterLower = (streamFilter || '').trim().toLowerCase();
  const lines = rawText.split(/\r?\n/);

  let totalBitrateKbps = 0;
  let foundBitrate = false;
  const rttSamples: number[] = [];
  const qualitySamples: number[] = [];
  const activePeers = new Set<string>();
  let detectedRist = false;
  let detectedStreamName: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    // Parse: metric_name{label="val",...} 12345.67
    const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/);
    if (!match) continue;

    const metricName = match[1].toLowerCase();
    const labelStr = match[2] || '';
    const numVal = Number(match[3]);
    if (!Number.isFinite(numVal)) continue;

    if (metricName.includes('rist')) detectedRist = true;

    if (filterLower && labelStr) {
      if (!labelStr.toLowerCase().includes(filterLower)) {
        continue;
      }
    }

    // Extract unique peer identifier for multi-link aggregation, and stream/cname separately
    const peerIdMatch = labelStr.match(/(?:peer_id|peer|id)="([^"]+)"/i);
    const streamMatch = labelStr.match(/(?:cname|stream|name|path)="([^"]+)"/i);
    const peerKey = peerIdMatch ? peerIdMatch[1] : (labelStr || 'default');
    if (!detectedStreamName && streamMatch) {
      detectedStreamName = streamMatch[1];
    }

    // Bitrate / bandwidth metrics
    const isRetryOrSend =
      metricName.includes('retry') ||
      metricName.includes('retrans') ||
      metricName.includes('nack') ||
      metricName.includes('sent');
    if (
      !isRetryOrSend &&
      (metricName.includes('bitrate') || metricName.includes('bandwidth')) &&
      (metricName.includes('rist') || metricName.includes('srt') || metricName.includes('stream') || metricName.includes('receiver') || metricName.includes('peer'))
    ) {
      let kbps = numVal;
      if (metricName.includes('mbps') || metricName.includes('mbit')) {
        kbps = numVal * 1000;
      } else if (metricName.includes('kbps') || metricName.includes('kbit')) {
        kbps = numVal;
      } else if (metricName.includes('bytes')) {
        kbps = (numVal * 8) / 1000;
      } else if (metricName.includes('bps') || metricName.includes('bandwidth') || numVal > 50000) {
        kbps = numVal / 1000;
      }
      totalBitrateKbps += Math.max(0, kbps);
      foundBitrate = true;
      if (kbps > 0) activePeers.add(peerKey);
      continue;
    }

    // RTT metrics
    if (
      metricName.includes('rtt') &&
      !metricName.includes('min') &&
      !metricName.includes('max') &&
      (metricName.includes('rist') || metricName.includes('srt') || metricName.includes('peer') || metricName.includes('stream'))
    ) {
      const rttMs = metricName.endsWith('_seconds') || metricName.endsWith('_sec') ? numVal * 1000 : numVal;
      if (rttMs >= 0) rttSamples.push(rttMs);
      continue;
    }

    // Quality metrics (0..100)
    if (metricName.includes('quality') && (metricName.includes('rist') || metricName.includes('peer'))) {
      if (numVal >= 0 && numVal <= 100) qualitySamples.push(numVal);
    }
  }

  if (!foundBitrate) return null;

  const avgRtt = rttSamples.length > 0
    ? Math.round(rttSamples.reduce((sum, v) => sum + v, 0) / rttSamples.length)
    : undefined;
  const avgQuality = qualitySamples.length > 0
    ? Math.round(qualitySamples.reduce((sum, v) => sum + v, 0) / qualitySamples.length)
    : undefined;

  return {
    bitrateKbps: Math.round(totalBitrateKbps),
    ...(avgRtt !== undefined ? { rttMs: avgRtt } : {}),
    ...(avgQuality !== undefined ? { quality: avgQuality } : {}),
    ...(activePeers.size > 0 ? { activeLinks: activePeers.size } : {}),
    ...(detectedStreamName ? { streamName: detectedStreamName } : {}),
    ...(detectedRist ? { protocol: 'rist' } : {}),
    connected: totalBitrateKbps > 0,
  };
}

function parseLibristFlow(
  flow: any,
  publisherKey?: string,
  multipath: boolean = true
): BitrateStatsData | null {
  if (!flow || typeof flow !== 'object') return null;

  const rawPeers: any[] = Array.isArray(flow.peers) ? flow.peers : [];
  const filterLower = (publisherKey || '').trim().toLowerCase();
  const matchedPeers = filterLower
    ? rawPeers.filter((p) => {
        const cname = String(p?.cname || p?.name || p?.id || '').toLowerCase();
        return cname.includes(filterLower);
      })
    : rawPeers;
  const peers = matchedPeers.length > 0 ? matchedPeers : rawPeers;

  let streamName: string | undefined = typeof flow.cname === 'string' ? flow.cname : undefined;
  const qualityValues: number[] = [];
  if (typeof flow?.stats?.quality === 'number' && Number.isFinite(flow.stats.quality)) {
    qualityValues.push(flow.stats.quality);
  }

  const getPeerBitrateBps = (p: any): number => {
    const s = p?.stats || p;
    const v = Number(s?.bitrate ?? s?.bandwidth ?? s?.bps ?? 0);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const getPeerRtt = (p: any): number | null => {
    const s = p?.stats || p;
    const v = Number(s?.rtt ?? s?.rtt_ms ?? s?.avg_rtt);
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  const isPeerAlive = (p: any): boolean => {
    const deadVal = p?.dead;
    return deadVal === undefined || deadVal === 0 || deadVal === false;
  };

  for (const peer of peers) {
    if (!streamName && typeof (peer?.cname || peer?.name) === 'string') {
      streamName = String(peer.cname || peer.name);
    }
    const q = Number(peer?.stats?.quality ?? peer?.quality);
    if (Number.isFinite(q) && q >= 0 && q <= 100 && qualityValues.length === 0) {
      qualityValues.push(q);
    }
  }

  let bitrateBps = 0;
  let rttMs: number | undefined;
  let activeLinks = 0;

  if (multipath) {
    // Exact NOALBS v2 multipath_metrics() algorithm:
    // 1. Exclude dead peers (peer.dead !== 0) and zero-traffic peers
    const activePeers = peers.filter((p) => isPeerAlive(p) && getPeerBitrateBps(p) > 0);
    activeLinks = activePeers.length;

    const peerBitrateSum = activePeers.reduce((sum, p) => sum + getPeerBitrateBps(p), 0);
    // 2. Prefer flow-level payload bitrate (avoids double-counting duplicated packets / retransmit overhead)
    const flowPayload = flow?.stats?.bitrate_payload ?? flow?.stats?.bitrate ?? flow?.bitrate_payload ?? flow?.bitrate ?? flow?.bandwidth;
    bitrateBps = typeof flowPayload === 'number' && Number.isFinite(flowPayload) && !filterLower
      ? Math.max(0, flowPayload)
      : peerBitrateSum;

    // 3. Traffic-weighted RTT so an idle/low-traffic degraded backup link never false-triggers a switch
    let weightedSum = 0;
    let weightTotal = 0;
    for (const p of activePeers) {
      const rtt = getPeerRtt(p);
      const bps = getPeerBitrateBps(p);
      if (rtt !== null && bps > 0) {
        weightedSum += rtt * bps;
        weightTotal += bps;
      }
    }
    if (weightTotal > 0) {
      rttMs = Math.round(weightedSum / weightTotal);
    } else {
      const aliveRtts = peers
        .filter(isPeerAlive)
        .map(getPeerRtt)
        .filter((v): v is number => v !== null);
      if (aliveRtts.length > 0) {
        rttMs = Math.round(aliveRtts.reduce((a, b) => a + b, 0) / aliveRtts.length);
      }
    }
  } else {
    // NOALBS v2 legacy_metrics() algorithm: sum peer bitrates + unweighted mean RTT
    const rtts: number[] = [];
    for (const p of peers) {
      const bps = getPeerBitrateBps(p);
      if (bps > 0) {
        bitrateBps += bps;
        activeLinks++;
      }
      const rtt = getPeerRtt(p);
      if (rtt !== null) rtts.push(rtt);
    }
    if (bitrateBps === 0 && typeof (flow?.stats?.bitrate ?? flow?.bitrate) === 'number') {
      bitrateBps = Math.max(0, Number(flow?.stats?.bitrate ?? flow?.bitrate));
    }
    if (rtts.length > 0) {
      rttMs = Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length);
    }
  }

  // librist / NOALBS reports bps; divide by 1000 (consistent with display kbps) unless clearly already small kbps
  const bitrateKbps = bitrateBps > 0 ? Math.round(bitrateBps > 20000 ? bitrateBps / 1000 : bitrateBps) : 0;
  const quality = qualityValues.length > 0
    ? Math.max(0, Math.min(100, Math.round(qualityValues.reduce((a, b) => a + b, 0) / qualityValues.length)))
    : undefined;

  return {
    bitrateKbps,
    ...(rttMs !== undefined ? { rttMs } : {}),
    ...(quality !== undefined ? { quality } : {}),
    activeLinks,
    ...(streamName ? { streamName } : {}),
    protocol: 'rist',
    connected: bitrateKbps > 0,
  };
}

/**
 * Pure parser for Belabox/SLS, RIST (NOALBS v2 receiver-stats / multipath, Local Bridge,
 * librist JSON, Prometheus /metrics), NOALBS, SRS, and Nginx RTMP stats payloads.
 */
export function parseBitrateStatsPayload(
  data: any,
  publisherKey?: string,
  options?: { multipath?: boolean }
): BitrateStatsData | null {
  if (!data) return null;
  const multipath = options?.multipath !== false;

  // 0. Prometheus / plain-text RIST or SRT metrics
  if (typeof data === 'string') {
    return parsePrometheusMetricsText(data, publisherKey);
  }
  if (data.isRaw && typeof data.rawText === 'string') {
    return parsePrometheusMetricsText(data.rawText, publisherKey);
  }

  if (typeof data !== 'object') return null;

  // 1. NOALBS v2 / librist `receiver-stats` JSON format (supports multipath traffic-weighted RTT & null offline)
  if ('receiver-stats' in data || 'receiver_stats' in data || 'receiverStats' in data) {
    const receiverStats = data['receiver-stats'] ?? data.receiver_stats ?? data.receiverStats;
    if (receiverStats == null) {
      // Explicit NOALBS offline contract: {"receiver-stats": null}
      return {
        bitrateKbps: 0,
        activeLinks: 0,
        protocol: 'rist',
        connected: false,
      };
    }
    if (receiverStats && typeof receiverStats === 'object') {
      const flow = receiverStats.flowinstant || receiverStats.flow_instant || receiverStats;
      const parsedFlow = parseLibristFlow(flow, publisherKey, multipath);
      if (parsedFlow) {
        // Enrich with local-bridge extras (nacksPerSec / cname) when both schemas are present
        return {
          ...parsedFlow,
          ...(typeof data.nacksPerSec === 'number' ? { nacksPerSec: data.nacksPerSec } : {}),
          ...(typeof data.streamName === 'string' && !parsedFlow.streamName ? { streamName: data.streamName } : {}),
        };
      }
    }
  }

  // 2. Local RIST Stats Bridge / Cloud RIST Telemetry JSON
  // e.g. { protocol: "rist", connected: true, bitrateKbps: 4200, rttMs: 42, quality: 99, activeLinks: 2 }
  if (typeof data.bitrateKbps === 'number' || typeof data.bitrate_kbps === 'number') {
    const filterLower = (publisherKey || '').trim().toLowerCase();
    const cname = typeof data.streamName === 'string'
      ? data.streamName
      : typeof data.cname === 'string'
        ? data.cname
        : undefined;
    if (filterLower && cname && !cname.toLowerCase().includes(filterLower)) {
      return { bitrateKbps: 0, connected: false, protocol: data.protocol === 'rist' ? 'rist' : undefined };
    }
    const kbps = Math.max(0, Math.round(Number(data.bitrateKbps ?? data.bitrate_kbps ?? 0)));
    const rttRaw = data.rttMs ?? data.rtt_ms ?? data.rtt;
    const rttMs = rttRaw !== null && rttRaw !== undefined && Number.isFinite(Number(rttRaw))
      ? Math.max(0, Math.round(Number(rttRaw)))
      : undefined;
    const quality = typeof data.quality === 'number' && Number.isFinite(data.quality)
      ? Math.max(0, Math.min(100, Math.round(data.quality)))
      : undefined;
    const activeLinks = typeof data.activeLinks === 'number' && Number.isFinite(data.activeLinks)
      ? Math.max(0, Math.round(data.activeLinks))
      : undefined;
    const nacksPerSec = typeof data.nacksPerSec === 'number' && Number.isFinite(data.nacksPerSec)
      ? Math.max(0, data.nacksPerSec)
      : undefined;

    return {
      bitrateKbps: kbps,
      ...(rttMs !== undefined ? { rttMs } : {}),
      ...(quality !== undefined ? { quality } : {}),
      ...(activeLinks !== undefined ? { activeLinks } : {}),
      ...(nacksPerSec !== undefined ? { nacksPerSec } : {}),
      ...(cname ? { streamName: cname } : {}),
      protocol: data.protocol === 'rist' ? 'rist' : undefined,
      connected: typeof data.connected === 'boolean' ? data.connected : kbps > 0,
    };
  }

  // 3. librist `sender-stats` or standalone `peers` array
  const senderStats = data['sender-stats'] || data.sender_stats || data.senderStats;
  if (senderStats && typeof senderStats === 'object') {
    const peer = senderStats.peer || senderStats;
    const peers = Array.isArray(senderStats.peers) ? senderStats.peers : [peer];
    const parsed = parseLibristFlow({ peers }, publisherKey, multipath);
    if (parsed) return parsed;
  }
  if (Array.isArray(data.peers) && data.peers.length > 0) {
    const parsed = parseLibristFlow({ peers: data.peers, stats: data.stats }, publisherKey, multipath);
    if (parsed) return parsed;
  }

  // 3. Format: Belabox/SLS "sessions" (Standard SLS)
  if (data.sessions && Array.isArray(data.sessions)) {
    const session = publisherKey
      ? data.sessions.find((s: any) => s.pub_id === publisherKey || s.cname === publisherKey)
      : data.sessions[0];

    if (session) {
      const rawRate = Number(session.bitrate || session.bps || session.bandwidth || 0);
      const kbps = rawRate > 20000 || session.bps || session.bandwidth ? Math.round(rawRate / 1000) : Math.round(rawRate);
      return {
        bitrateKbps: kbps,
        ...(session.rtt !== undefined && session.rtt !== null ? { rttMs: Math.round(Number(session.rtt)) } : {}),
        ...(typeof session.quality === 'number' ? { quality: Math.round(session.quality) } : {}),
        ...(typeof session.activeLinks === 'number' ? { activeLinks: session.activeLinks } : {}),
        connected: kbps > 0,
      };
    }
  }

  // 4. Format: SRS /api/v1/streams/ (`{ code: 0, streams: [{ name, publish: { active }, kbps: { recv_30s } }] }`)
  if (Array.isArray(data.streams)) {
    const stream = publisherKey
      ? data.streams.find((s: any) => s.name === publisherKey || s.stream === publisherKey || s.key === publisherKey)
      : data.streams.find((s: any) => s?.publish?.active) || data.streams[0];

    if (stream) {
      const kbps = Number(
        stream?.kbps?.recv_30s ??
        stream?.kbps?.recv ??
        stream?.bitrate_kbps ??
        stream?.bitrateKbps ??
        stream?.bitrate ??
        0
      );
      if (Number.isFinite(kbps)) {
        const normalizedKbps = kbps > 50000 ? Math.round(kbps / 1000) : Math.round(kbps);
        const rtt = stream.rtt ?? stream.rtt_ms ?? stream.ping;
        return {
          bitrateKbps: normalizedKbps,
          ...(rtt !== undefined && rtt !== null ? { rttMs: Math.round(Number(rtt)) } : {}),
          streamName: stream.name || stream.stream,
          connected: stream?.publish?.active !== undefined ? Boolean(stream.publish.active) : normalizedKbps > 0,
        };
      }
    }
  }

  // 5. Format: NOALBS /api/streams (Array of objects)
  if (Array.isArray(data)) {
    const stream = publisherKey
      ? data.find((s: any) => s.name === publisherKey || s.key === publisherKey || s.cname === publisherKey)
      : data[0];

    if (stream) {
      let rate = 0;
      const bitrateVal = stream.bitrate ?? stream.bps ?? stream.bandwidth ?? stream.bitrate_kbit ?? stream.bitrate_kbps ?? 0;
      const rateStr = String(bitrateVal);

      if (rateStr.toLowerCase().includes('mbps')) {
        rate = parseFloat(rateStr) * 1000;
      } else if (rateStr.toLowerCase().includes('kbps')) {
        rate = parseFloat(rateStr);
      } else {
        const num = parseFloat(rateStr) || 0;
        rate = (stream.bps || stream.bandwidth || num > 50000) ? num / 1000 : num;
      }

      const rtt = stream.rtt ?? stream.rtt_ms ?? stream.ping;
      return {
        bitrateKbps: Math.round(rate),
        ...(rtt !== undefined && rtt !== null ? { rttMs: Math.round(Number(rtt)) } : {}),
        ...(typeof stream.quality === 'number' ? { quality: Math.round(stream.quality) } : {}),
        connected: rate > 0,
      };
    }
  }

  // 6. Format: NOALBS / Belabox "publishers" object
  if (data.publishers && typeof data.publishers === 'object') {
    const pubKeys = Object.keys(data.publishers);
    const pubKey = publisherKey && data.publishers[publisherKey]
      ? publisherKey
      : pubKeys[0];

    const pub = data.publishers[pubKey];
    if (pub && pub.connected !== false) {
      const raw = Number(pub.bitrate || pub.bps || pub.bandwidth || 0);
      const divisor = (pub.bps || pub.bandwidth || raw > 50000) ? 1000 : 1;
      return {
        bitrateKbps: Math.round(raw / divisor),
        ...(pub.rtt !== undefined && pub.rtt !== null ? { rttMs: Math.round(Number(pub.rtt)) } : {}),
        connected: raw > 0,
      };
    }
  }

  // 7. Format: Direct stream objects (e.g. { "bps": 5000000, "rtt": 20 } or { "bandwidth": 4500000, "rtt": 35 })
  if (
    data.bps !== undefined ||
    data.bitrate !== undefined ||
    data.bandwidth !== undefined ||
    data.bw_video !== undefined ||
    data.bitrate_kbit !== undefined
  ) {
    const rate = Number(data.bitrate ?? data.bps ?? data.bandwidth ?? data.bw_video ?? data.bitrate_kbit ?? 0);
    const divisor = (data.bps !== undefined || data.bandwidth !== undefined || data.bw_video !== undefined || rate > 50000) ? 1000 : 1;
    const rttRaw = data.rtt ?? data.rtt_ms ?? data.rttMs ?? data.ping;
    return {
      bitrateKbps: Math.max(0, Math.round(rate / divisor)),
      ...(rttRaw !== undefined && rttRaw !== null && Number.isFinite(Number(rttRaw))
        ? { rttMs: Math.round(Number(rttRaw)) }
        : {}),
      ...(typeof data.quality === 'number' ? { quality: Math.round(data.quality) } : {}),
      connected: rate > 0,
    };
  }

  // 8. Format: Nginx RTMP Stats (Deeply nested)
  try {
    if (data.rtmp && data.rtmp.server) {
      const apps = Array.isArray(data.rtmp.server)
        ? data.rtmp.server[0].application
        : data.rtmp.server.application;

      const appList = Array.isArray(apps) ? apps : [apps];
      for (const app of appList) {
        const streams = app.live ? (Array.isArray(app.live.stream) ? app.live.stream : [app.live.stream]) : [];
        const stream = publisherKey
          ? streams.find((s: any) => s.name === publisherKey)
          : streams[0];

        if (stream && (stream.bw_video || stream.bw_in)) {
          return {
            bitrateKbps: Math.round((Number(stream.bw_video || stream.bw_in) || 0) / 1024),
            rttMs: 0,
            connected: true,
          };
        }
      }
    }
  } catch {
    // Ignore nested parsing errors
  }

  return null;
}

export async function fetchBitrateStats(
  url: string,
  publisherKey?: string,
  options?: { silent?: boolean; timeoutMs?: number; multipath?: boolean }
): Promise<BitrateStatsData | null> {
  if (!url) return null;

  const normalizedUrl = /^https?:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`;

  try {
    // Check health status before fetching
    if (!canUseApi('bitrate')) {
      return null;
    }

    const isBrowser = typeof window !== 'undefined';
    const isHttps = normalizedUrl.startsWith('https://');
    const isLocalTarget = isLocalNetworkUrl(normalizedUrl);
    const isLoopbackTarget = isLoopbackUrl(normalizedUrl);
    const timeoutMs = options?.timeoutMs ?? (isLocalTarget ? 2500 : 4500);

    let hostname = '';
    try {
      hostname = new URL(normalizedUrl).host;
    } catch {}

    let response: Response;
    const cacheBuster = `t=${Date.now()}`;
    const directUrl = normalizedUrl.includes('?') ? `${normalizedUrl}&${cacheBuster}` : `${normalizedUrl}?${cacheBuster}`;
    const knownCorsBlocked = Boolean(hostname && (Date.now() - (corsBlockedHosts.get(hostname) || 0) < 60000));

    if (isBrowser && isLocalTarget) {
      // Local/LAN RIST or SRT stats endpoint (127.0.0.1, localhost, 192.168.x.x, 10.x.x.x, etc.):
      // ALWAYS fetch directly from the browser / OBS Browser Source — never waste a Vercel proxy call!
      try {
        response = await fetchWithRetry(directUrl, {
          timeout: timeoutMs,
          headers: { Accept: 'application/json, text/plain, */*' },
          mode: 'cors',
          cache: 'no-store',
        }, 0);
      } catch (localErr) {
        // If a LAN IP (e.g. http://192.168.1.50:8080/stats) failed from an https:// page due to Mixed Content / CORS,
        // try routing through the local RIST bridge loopback proxy at http://127.0.0.1:4849/proxy
        if (!isLoopbackTarget) {
          const bridgeProxyUrl = `http://127.0.0.1:4849/proxy?url=${encodeURIComponent(normalizedUrl)}&${cacheBuster}`;
          response = await fetchWithRetry(bridgeProxyUrl, {
            timeout: 2500,
            headers: { Accept: 'application/json, text/plain, */*' },
            mode: 'cors',
            cache: 'no-store',
          }, 0);
        } else {
          throw localErr;
        }
      }
    } else if (isBrowser && isHttps && !knownCorsBlocked) {
      let directHttpStatus = 0;
      try {
        response = await fetchWithRetry(directUrl, {
          timeout: timeoutMs,
          headers: { Accept: 'application/json, text/plain, */*' },
          mode: 'cors',
        }, 0);
        directHttpStatus = response.status;
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
      } catch {
        // If the browser received an HTTP error status directly (CORS allowed), stream is offline — skip Vercel proxy
        if (directHttpStatus >= 400) {
          return null;
        }
        if (hostname) {
          corsBlockedHosts.set(hostname, Date.now());
        }
        const proxyUrl = `/api/bitrate?url=${encodeURIComponent(normalizedUrl)}&${cacheBuster}`;
        response = await fetchWithRetry(proxyUrl, {
          timeout: 5000,
          headers: { Accept: 'application/json, text/plain, */*', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
          cache: 'no-store',
        }, 0);
      }
    } else {
      // Use proxy for remote HTTP, non-browser server calls, or cached CORS-blocked HTTPS hosts
      const fetchUrl = isBrowser
        ? `/api/bitrate?url=${encodeURIComponent(normalizedUrl)}&${cacheBuster}`
        : directUrl;
      response = await fetchWithRetry(fetchUrl, {
        timeout: 5000,
        headers: { Accept: 'application/json, text/plain, */*', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
        cache: 'no-store',
      }, 0);
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const rawText = await response.text();
    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { rawText, isRaw: true };
    }

    // If the proxy returned an error object inside the 200 response
    if (data && data.error) {
      throw new Error(`Proxy error: ${data.error}`);
    }

    // Record success
    recordApiSuccess('bitrate');

    return parseBitrateStatsPayload(data, publisherKey, { multipath: options?.multipath });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    if (!options?.silent) {
      const now = Date.now();
      if (now - lastBitrateErrorLogAt > 15000) {
        lastBitrateErrorLogAt = now;
        console.warn(`[📡 Bitrate] Could not reach ${normalizedUrl}: ${errorMessage}`);
      }
      ApiLogger.warn('bitrate', 'Failed to fetch bitrate stats', { url: normalizedUrl, error: errorMessage });
      if (!isLocalNetworkUrl(normalizedUrl)) {
        recordApiFailure('bitrate', errorMessage);
      }
    }
    return null;
  }
}

// === 🛠️ API HELPER FUNCTIONS ===

/**
 * Creates a consistent error response
 */
export function createErrorResponse(message: string, status: number = 400) {
  return Response.json({ success: false, error: message }, { status });
}

/**
 * Creates a consistent success response
 */
export function createSuccessResponse(data?: Record<string, unknown>) {
  return Response.json({ success: true, ...data });
} 