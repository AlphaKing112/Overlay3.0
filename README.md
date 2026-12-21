# 🎮 IRL & Gaming Streaming Overlay 3.0

> **A full-featured, real-time IRL & gaming stream overlay, admin control center, GPS map source, and automated OBS scene switcher built with Next.js 16 (Turbopack), React 19, MapLibre GL, Server-Sent Events (SSE), and Upstash Redis.**

Designed for creators streaming with **OBS Studio**, **Belabox / SRT**, **RTIRL GPS**, **Twitch**, **StreamElements**, **Pulsoid**, and **Discord**. Configure everything live from mobile or desktop with instant zero-reload SSE sync — and paste most API keys directly inside the **`/settings`** UI without touching environment variables or redeploying.

---

## ✨ Highlights

- **🎨 16 Overlay Fonts & 10 Box Designs**: Switch typography (`Montserrat`, `Space Grotesk`, `Orbitron`, `Rajdhani`, `Bebas Neue`, `Russo One`, `Bangers`, etc.) and card styles (`Modern Obsidian`, `Tactical HUD`, `Neon Cyberpunk`, `Crimson Esport`, `Sunset Synth`, `Prestige Gold`, `Frost White`, `Retro Arcade`, `Bold Hazard`, `Comic Pop`) live with zero refresh.
- **📍 Location, Time & Upgraded Weather Warnings**: Real-time RTIRL + LocationIQ reverse geocoding, official US National Weather Service (`api.weather.gov`) active alerts, global storm/wind/fog/heat/freeze hazard badges, independent **Weather Size Scale (`50%–300%`)**, and sample warning preview mode.
- **🗺️ Dedicated Full-Screen GPS Map (`/map`) + In-Overlay Minimap**: Standalone `1080p` / `720p` / vertical `1080x1920` / `720x1280` OBS map source with customizable HUD telemetry (speed, clock, altitude, coords, compass, breadcrumb trail) plus an adaptive minimap on `/overlay`.
- **⏱️ Subathon / Countdown Timer**: Persistent countdown timer synced across browser sources (`Start`, `Pause`, `Reset`, quick `+30s` to `+1h` / `-1m` / `-5m` controls), **auto-adding time on Twitch subs (including gifted multipliers) and StreamElements donations/Bits** with 6 themes, 6 accent colors, and burst animations.
- **⚡ Switcher Studio (`/low-bitrate`) & Bitrate Monitor**: Real-time Belabox bitrate (kbps) and RTT latency tracking with automated OBS WebSocket scene switching (`Live` ↔ `Low Bitrate` ↔ `Offline/BRB` / `Starting` / `Refresh` / `Ending` / `Privacy`).
- **🎬 Cloud & Replay `!clip` + 📸 Live `!pic` to Discord**: Let Twitch viewers clip the stream (`!clip`, `!clip 30`) or snap a 1080p screenshot (`!pic`) straight to Discord with cooldowns, optional StreamElements loyalty point costs, and overlay toast banners.
- **🎯 Goals, Distance, Sub Challenges & Fitness**: Sub & donation goal trackers, GPS Destination / Manual **Distance Goal Progress Bar** (with Google Maps coord paste & place search), **To-Do List synced with live Twitch sub challenges**, **Calorie Tracker**, **Pulsoid Heart Rate**, **Social Media Rotator**, and **Custom Links/Embeds**.
- **📱 Mobile-Friendly Admin Dashboard & Runtime Settings (`/settings`)**: Sidebar navigation, category filters, instant search, expandable sub-cards, toggle switches, D-pad nudging, and runtime API key inputs.

---

## 🗺️ Pages & Routes

| Route | Purpose |
| :--- | :--- |
| **`/`** | **Overlay Admin Dashboard** — Mobile-friendly control center with sidebar navigation, search, live preview, D-pads, scale sliders, and quick-copy OBS links. |
| **`/overlay`** | **OBS Browser Source** — Main `1920×1080` transparent overlay driven by real-time SSE updates, GPS, weather, OBS WebSocket, Twitch IRC, and StreamElements. |
| **`/map`** | **Full-Screen Map OBS Source** — Dedicated MapLibre GL GPS webpage (`?res=1080p`, `720p`, `1080x1920`, `720x1280`, or canvas fill) with configurable telemetry HUD. |
| **`/low-bitrate`** | **Switcher Studio** — Belabox SRT monitor, automated OBS scene switcher rules, raid handling, and chat command permissions/alias editor. |
| **`/settings`** | **Configuration & Runtime Keys** — Configure RTIRL, LocationIQ, OpenWeatherMap, Pulsoid, Belabox, StreamElements, Discord webhooks, polling intervals, and `!clip`/`!pic` options without redeploying. |
| **`/login`** | **Admin Authentication** — Protects your admin dashboard and settings APIs with `ADMIN_PASSWORD`. |
| **`/twitch-auth`** | **Twitch OAuth Flow** — Connects your Twitch account for chat replies, Sub Goals, Subathon timer sync, `!so` avatars, and Cloud Clips. |

---

## 📋 All Features Breakdown

### 1. 🎨 Global Styling & Fonts
- **16 Curated Google Fonts** (with live typeface preview cards in Admin):
  `Montserrat`, `Inter`, `Poppins`, `Space Grotesk`, `Rajdhani`, `Orbitron`, `Teko`, `Bebas Neue`, `Oswald`, `Anton`, `Russo One`, `Righteous`, `Bangers`, `Permanent Marker`, `Courier Prime`, `Comic Neue`.
- **10 Visual Overlay Designs**:
  `Modern Obsidian`, `Tactical HUD`, `Neon Cyberpunk`, `Crimson Esport`, `Sunset Synth`, `Prestige Gold`, `Frost White` (high-legibility light glass for bright IRL scenes), `Retro Arcade`, `Bold Hazard`, `Comic Pop`.

### 2. 📍 Location, Time & Weather
- **Master Visibility & Flexible Layout**: Show/hide the entire block, combine Time/Date with Location/Weather into a single pill, swap Left & Right boxes, toggle card background, and adjust block scale (`30%–300%`).
- **6 Location Modes**: `Neighbourhood`, `City`, `State`, `Country`, `Custom` (+ optional Country Name & Flag), or `Hidden` (plus automatic ocean/sea/gulf nautical fallback & flags).
- **Independent Time & Date**: Toggle Clock and/or Date separately, backed by LocationIQ / OpenWeatherMap timezone and sunrise/sunset day/night detection.
- **Weather & Upgraded Weather Warnings**:
  - **Independent Weather Size Scale (`50%–300%`)** without changing Time or Location sizes.
  - Display `°F Only` or dual `°C (°F)`, condition icon/text modes (`Always Show`, `Auto`, `Hidden`), and works independently even when Location is `Hidden`.
  - **Official US NWS Active Alerts (`api.weather.gov`)** fetched in parallel (no API key needed) + global OpenWeatherMap hazard badges covering **Tornado, Severe Thunderstorm, Freezing Rain, Heavy Rain/Snow, Sleet, Squall, Smoke, Dust/Sandstorm, Dense Fog (`≤ 400m` visibility), High/Damaging Winds (`25–50+ mph`), Heat Advisory/Extreme Heat (`feelsLike`), and Freeze/Extreme Cold**.
  - **Alert Sensitivity (`All Alerts` vs `Severe Only`)** and **Preview Sample Warning** switch to test alert sizing in OBS anytime.

### 3. 🗺️ Full-Screen Map (`/map`) & Mini Radar Overlay
- **Dedicated `/map` OBS Source**: Supports landscape (`1080p`, `720p`), vertical (`1080x1920`, `720x1280`), and `fill` canvas modes, one-click link copy, custom zoom (`1x–20x`), HUD scale presets (`75%–150%`), and individual toggles for Master HUD, Speedometer, Clock, Altitude, Coordinates, Location Name, Compass/Heading, GPS Live Badge, and Breadcrumb Trail.
- **In-Overlay Minimap**: Set to `Always Show`, `Auto on Movement`, or `Hidden` (fades in automatically when moving >5 km/h), with `Auto (Day/Night)`, `GTA 5 Map`, or `Dark Vector` styles, `Circle` / `Square` shapes, scale (`50%–200%`), left/right edge anchor, and D-pad nudge.

### 4. ⏱️ Subathon / Countdown Timer
- **Server-Synced Live Timer (`/api/countdown`)**: Persists remaining time across refreshes and OBS reloads.
- **Live Controls**: `Start`, `Pause`, `Reset to Start Duration`, quick buttons (`+30s`, `+1m`, `+2m`, `+5m`, `+10m`, `+30m`, `+1h`, `-1m`, `-5m`), plus custom Minutes/Seconds add & subtract.
- **Automated Twitch Subs & StreamElements Donations/Bits**: Automatically adds customizable seconds per sub (multiplied automatically on gifted subs) and per donation (`Scale per $1` or `Fixed per donation`, with configurable minimum amount).
- **6 Designs & 6 Colors**: `Frosted Glass Capsule`, `Cyberpunk Neon HUD`, `IRL Broadcast Pill`, `Retro Arcade Scoreboard`, `Tactical HUD Brackets`, `Minimal Floating Glow` in `Cyan`, `Neon Green`, `Cyber Pink`, `Sunset Gold`, `Crimson Red`, or `Twitch Violet` — with animated `+Time` burst popups (`Test Sub Anim`, `Test Dono Anim`, `Test Manual Anim`), anchor positions, scale, and D-pad offset.

### 5. 🛼 Distance Goal Progress Bar
- **Manual Counter Mode** (quick-add increments, manual editing, optional auto-GPS accumulation) or **Realtime GPS Destination Mode**:
  - Built-in **Place / Landmark Search** auto-filling destination name & coordinates.
  - **Quick Paste Google Maps Coordinates** (supports decimal or DMS formats).
  - Auto-captures Journey Start coordinates on Go Live + **Reset & Start New Journey** button.
- **Styling**: 5 accent colors (`Neon Green`, `Electric Blue`, `Cyber Pink`, `Sunset Orange`, `Gold`), 6 bar styles (`Glass Pill`, `Compact Pill`, `Cyberpunk Neon HUD`, `Minimal Slim Bar`, `Borderless Glass`, `Frameless`), 5 font styles, customizable title/icon/labels, `Test Fill Animation`, scale (`50%–200%`), and D-pad positioning.

### 6. 💰 Donation Goals, 🔔 Twitch Sub Goals & 🔥 Calorie Tracker
- **Donation Goals**: Multiple progress bars with custom prefix text, live StreamElements tip integration & donation toast notifications, per-goal auto-hide timer (in minutes), inline edit/show/hide/reset, scale (`30%–300%`), and D-pad offset.
- **Twitch Sub Goals**: Total & Daily subscriber targets synced live via Twitch OAuth, Bar or Text-Only modes, font selector, background & drop-shadow toggles, scale (`30%–300%`), and D-pad offset.
- **Calorie Tracker**: Real-time calorie burn progress bar derived from walking distance (`100–2000 kcal` goal), scale (`50%–200%`), and D-pad offset.

### 7. ✅ To-Do List & Live Sub Challenges
- Create **Regular To-Do Tasks** (with optional completion counters) alongside **Sub Goal Challenges** bound dynamically to **New Subs (From 0)**, **Daily Subs**, or **Total Subs** counters.
- Automatically tracks Twitch subs and highlights completed sub challenges (`DO CHALLENGE`) on screen, with customizable badge text (`SUBS`, `DAILY SUBS`, `TOTAL SUBS`), header text scale, card background toggle, corner docking, and D-pad controls.

### 8. 📡 Belabox Bitrate, Switcher Studio (`/low-bitrate`) & 🏥 Telemetry
- **Bitrate & Low Bitrate Warning**: Live Belabox bitrate readout anchored to Location or Time, plus a 7-style Low Bitrate Alert popup with customizable low/critical kbps thresholds, scale, and D-pad.
- **Automated OBS Scene Switching**: Switches scenes in OBS WebSocket v5 automatically between **Starting**, **Live**, **Low Bitrate**, and **Offline/BRB**, plus RTT latency triggers, audio-fix scene refresh cycling, and automatic stream stop on Twitch raid.
- **Altitude, Speed & Heart Rate**: Elevation (`>500m` auto or always), speedometer (`≥10 km/h` auto or always), and **Pulsoid Heart Rate (BPM)** monitor with animated pulse color thresholds.

### 9. 🎬 Clipping (`!clip`), 📸 Snapshots (`!pic`), 📣 Shoutouts (`!so`) & Chat Bot
- **Dual `!clip` Engines**:
  - **🟣 Twitch Cloud Clip (Recommended)**: Calls Twitch Helix API directly — uses **0 PC storage** and posts playable embedded Twitch clips to Discord.
  - **🎬 OBS Replay Buffer MP4**: Uses the local Node bridge (`npm run clip-bridge` / `start-clip-bridge.bat`) + FFmpeg to trim the last 10–60s from OBS Replay Buffer and upload an MP4 straight to Discord.
- **`!pic` Live Stream Snapshot**: Captures an active 1080p frame via OBS WebSocket, flashes an on-screen camera toast, and uploads to your Discord webhook.
- **`!so @username` Collab Shoutouts**: Displays an animated Twitch streamer card (avatar + category) on stream and sends a customizable chat template (`{username}`, `{game}`, `{url}`), with role permissions (`Broadcaster`, `Mods`, `VIPs`, `Everyone`).
- **StreamElements Points & Cooldowns**: Set custom loyalty point costs (with automatic refunds on capture failure) or run in Free Mode with per-user cooldowns.

### 10. 📲 Social Media Rotator & 🔗 Custom Links / Embeds
- **Social Media Rotator**: Cycles active handles for **Kick, Twitch, YouTube, Instagram, TikTok, and X / Twitter** with 5 box themes, 11 typography options, top/bottom center placement, timed Show/Hide loop animation, scale, and D-pad.
- **Custom Links & Embeds**: Display text callouts (e.g. Discord invite) or embed full 3rd-party browser widgets (`1080p`, `720p`, `800x600`, auto-converting YouTube watch links to autoplay embeds) with per-item scale and D-pad nudging.

---

## 🚀 How Any User Can Set This Up & Deploy

### 1. Fork / Clone & Deploy on Vercel

1. **Fork or clone this repository**:
   ```bash
   git clone https://github.com/AlphaKing112/Overlay3.0.git
   cd Overlay3.0
   npm install
   ```
2. **Create a free Redis database** on [Upstash](https://upstash.com) (or in Vercel Dashboard → **Storage / Marketplace → Upstash Redis**).
3. **Deploy to Vercel** (via GitHub import at [vercel.com/new](https://vercel.com/new) or CLI):
   ```bash
   npx vercel --prod
   ```
4. **Configure Environment Variables in Vercel** *(Project → Settings → Environment Variables)*:
   - **`ADMIN_PASSWORD`** *(Required)* — Password used at `/login` to unlock your dashboard and settings APIs.
   - **`KV_REST_API_URL`** *(Required)* — Upstash / Vercel KV REST URL.
   - **`KV_REST_API_TOKEN`** *(Required)* — Upstash / Vercel KV REST token.
   - **`API_SECRET`** & **`NEXT_PUBLIC_API_SECRET`** *(Recommended)* — Random 64-character hex string (e.g. `openssl rand -hex 32`) used for signed overlay requests.
   - **`KV_REST_API_READ_ONLY_TOKEN`** *(Optional)* — Upstash read-only token if provided by your database.
   - **`NEXT_PUBLIC_TWITCH_CLIENT_ID`** *(Optional)* — Twitch Developer App Client ID if using your own Twitch app (or use the `/settings` runtime keys below).

   > 💡 **Tip**: You do **not** need to add RTIRL, LocationIQ, OpenWeatherMap, Pulsoid, Belabox, StreamElements, or Discord Webhook keys in Vercel! All of those can be saved directly in **`/settings` → API Keys & Tokens** after your first deploy.

---

### 2. Configure API Keys & Connections (`/settings`)

1. Visit `https://your-site.vercel.app/login` and sign in with your **`ADMIN_PASSWORD`**.
2. Open **`⚙️ Settings`** (`/settings` → **API Keys & Tokens**) and paste any free keys you want to use:
   - **RTIRL Pull Key** ([rtirl.com](https://rtirl.com)) — Live GPS coordinates, speed, and altitude.
   - **LocationIQ Key** ([locationiq.com](https://locationiq.com)) — Reverse geocoding for street/neighbourhood/city names & accurate timezones (free tier: 5,000 req/day).
   - **OpenWeatherMap Key** ([openweathermap.org](https://openweathermap.org/api)) — Live temperature, conditions, wind/visibility hazards, and sunrise/sunset detection (free tier: 1,000 req/day).
   - **Belabox Publisher Key / Cloud Stats URL** ([cloud.belabox.net](https://cloud.belabox.net)) — Live SRT bitrate & RTT latency + automatic scene switching.
   - **Pulsoid Token** ([pulsoid.net](https://pulsoid.net)) — Live Heart Rate BPM.
   - **StreamElements JWT Token** ([streamelements.com](https://streamelements.com)) — Live donation tracking, Subathon donation timer additions, and `!clip`/`!pic` point deductions.
3. Click **`Twitch Login`** in the Admin header and authorize Twitch to enable IRC chat commands, live Sub Goals, Subathon sub time additions, Shoutouts, and Twitch Cloud Clips.
4. For **`!pic` & `!clip` Discord posting**, add your Discord Channel Webhook URLs under `/settings` → **Snapshot (!pic)** and **Stream Clipping (!clip)**.

---

### 3. Add Sources to OBS Studio

#### Main Overlay (`/overlay`)
1. In OBS Studio: **Sources → `+` → Browser**.
2. Set:
   - **URL**: `https://your-site.vercel.app/overlay`
   - **Width**: `1920` | **Height**: `1080`
   - **UNCHECK** `Shutdown source when not visible` *(keeps real-time telemetry, countdowns, and chat triggers active)*
   - **UNCHECK** `Refresh browser when scene becomes active`
3. Click **OK**.

#### Standalone Full-Screen GPS Map (`/map`, optional)
1. In Admin **`🗺️ Map`**, choose your resolution (`1080p Horizontal`, `720p Horizontal`, `1080x1920 Vertical`, `720x1280 Vertical`, or `Auto-Fill`) and click **📋 Copy Map Link**.
2. Add it as a separate **OBS Browser Source** using the matching dimensions.

#### OBS WebSocket Integration (for Scene Switching, `!pic`, & `!start`/`!end`)
1. In OBS Studio: **Tools → WebSocket Server Settings → Enable WebSocket Server**.
2. Open **`⚡ Switcher Studio`** (`/low-bitrate`) and enter your OBS WebSocket URL (default `ws://localhost:4455`) and password, then configure your scene names (`Live`, `Low`, `Offline`, `Starting`, `Refresh`, `Ending`, `Privacy`).

#### Optional: Local OBS Replay Buffer Clip Bridge (MP4 Mode)
Only needed if you want `!clip` to slice local OBS Replay Buffer recordings instead of Twitch Cloud Clips:
1. In OBS Studio **Settings → Output → Replay Buffer**, enable **Replay Buffer** (`60–120s`).
2. Run **`npm run clip-bridge`** (or double-click `start-clip-bridge.bat` on Windows).
3. In **`/settings` → Stream Clipping (!clip)**, select **OBS Replay Buffer MP4**.

---

## 💬 Twitch Chat Commands Reference

### Viewer Commands
| Command | Aliases | Description |
| :--- | :--- | :--- |
| `!clip` / `!clip [sec]` | `!cliptheclip`, `!replay`, `!highlight` | Creates a Twitch Cloud Clip or local Replay Buffer MP4 and posts it to Discord (supports `!clip 30`, optional custom title, cooldowns & SE points). |
| `!pic` | `!picture`, `!screenshot`, `!snap` | Captures a live 1080p OBS screenshot and posts it to Discord with an on-screen camera banner. |
| `!so @user` | `!shoutout @user` | Displays an animated collab streamer shoutout card and posts a chat shoutout (configurable role permissions). |
| `!bitrate` | `!b` | Replies in chat with the current stream bitrate and health. |
| `!status` | — | Replies with current stream state, scene, and telemetry status. |
| `!weather` | — | Replies with live temperature, feels-like temp, condition, and location. |
| `!time` | — | Replies with your current local time and timezone at your GPS coordinates. |
| `!distance` | — | Replies with live Distance Goal progress (miles/km & remaining distance). |

### Broadcaster / Moderator Switcher & OBS Commands *(Configured in `/low-bitrate`)*
| Command | Aliases | Description |
| :--- | :--- | :--- |
| `!start` / `!stop` / `!rec` | `!startstream`, `!end`, `!endstream`, `!stopstream`, `!golive` | Start/stop OBS stream or trigger recording via OBS WebSocket. |
| `!switch <scene>` | `!ss <scene>` | Switch directly to a named OBS scene. |
| `!live` / `!low` / `!offline` | `!brb`, `!starting`, `!ending`, `!privacy`, `!pause` | Quick-switch to your configured preset OBS scenes. |
| `!fix` / `!refresh` | `!f`, `!ref`, `!fixaudio`, `!restartfeed`, `!resetsrt` | Cycles OBS scenes (`Current → Refresh → Live`) to clear frozen video or audio desync. |
| `!trigger <kbps>` / `!otrigger <kbps>` / `!rtrigger <ms>` | — | Update low-bitrate, offline-bitrate, or RTT switch thresholds live from chat. |
| `!autoswitch <on\|off>` | `!noalbs switch <on\|off>` | Enable or pause automatic scene switching from chat. |
| `!autostop <on\|off>` | — | Toggle automatic OBS stream stop after raiding out. |
| `!alias <add\|remove> <cmd> <alias>` | — | Add or remove custom chat command aliases live. |
| `!help` | `!noalbs` | Lists available switcher/chat commands in Twitch chat. |

---

## 💻 Local Development

```bash
# 1. Clone and install dependencies
git clone https://github.com/AlphaKing112/Overlay3.0.git
cd Overlay3.0
npm install

# 2. Create your local environment file and fill in ADMIN_PASSWORD + Upstash KV keys
cp .env.example .env.local

# 3. Start the Next.js development server
npm run dev

# 4. (Optional) Start the local OBS Replay Buffer bridge
npm run clip-bridge
```

Useful npm scripts from `package.json`:
- `npm run dev` — Start local Next.js dev server (`http://localhost:3000`).
- `npm run build` — Create optimized production build.
- `npm start` — Run production build locally.
- `npm run lint` — Run ESLint across the repo.
- `npm run clip-bridge` — Start `scripts/clip-bridge.js` for local Replay Buffer MP4 clipping.

---

## ☁️ Vercel Hobby Tier & Free API Quotas

This app is engineered to stay comfortably within Vercel's Hobby plan limits:
- Settings sync pushes via **SSE** (`/api/settings-stream`) with global in-memory caching so read traffic avoids unnecessary Upstash KV hits.
- Weather, NWS alerts, RTIRL GPS, LocationIQ, Pulsoid, Belabox, and MapLibre map tiles run **client-side inside your browser/OBS source** with visibility-aware intervals so they do **not** burn Vercel Serverless Function compute.
- Rate-limited and cached `/api/bitrate` endpoints minimize external polls when viewers or multiple sources are open.

| Service | Usage | Free Tier Notes |
| :--- | :--- | :--- |
| **Upstash Redis / Vercel KV** | Cloud settings & SSE sync | 10,000 commands/day free tier |
| **RTIRL** | Realtime GPS, speed, altitude | Unlimited free pull key |
| **LocationIQ** | Reverse geocoding & timezones | 5,000 requests/day free tier |
| **OpenWeatherMap** | Live temperature & conditions | 1,000 requests/day free tier |
| **National Weather Service** | Official US active severe alerts | Free, no API key required |
| **Pulsoid** | Heart rate BPM | Free tier available |
| **Belabox** | Live SRT bitrate & RTT | Included with Belabox cloud |

---

## 🛠️ Tech Stack

- **Framework**: Next.js 16 (App Router, Turbopack) & React 19
- **Database & Real-Time Sync**: Upstash Redis REST API (`@vercel/kv`) + Server-Sent Events (SSE)
- **Maps**: MapLibre GL WebGL (`maplibre-gl`) + Geo/Nautical fallbacks
- **OBS Control**: `obs-websocket-js` v5
- **Styling**: Responsive dark-glass Admin UI & CSS-variable animated Overlay system
- **Hosting**: Vercel Serverless

---

## 📄 License

Open-source under the [MIT License](LICENSE). Feel free to fork, customize, and deploy for your own streams!
