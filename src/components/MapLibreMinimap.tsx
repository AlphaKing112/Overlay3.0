"use client";

import { useEffect, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { MapZoomLevel } from '@/types/settings';

interface MapLibreMinimapProps {
  lat: number;
  lon: number;
  isVisible: boolean;
  zoomLevel: MapZoomLevel;
  customZoom?: number;
  timezone?: string;
  isNight?: boolean; // Pass day/night state from parent
  mapStyle?: 'auto' | 'standard' | 'dark' | 'gta' | 'gta5';
  shape?: 'circle' | 'square';
}


const MINIMAP_CONFIG = {
  ZOOM_LEVELS: {
    neighbourhood: 15,  // Neighbourhood - streets & buildings (Clear street names)
    city: 13,          // City - whole city view (Major avenues/streets)
    state: 8,          // State - state/province view
    country: 5,       // Country - country view
    ocean: 3,          // Ocean - coastal view from sea
    continental: 1     // Continental - trans-oceanic, see entire ocean
  },
  MARKER_SIZE: 12,
  MARKER_COLOR: "#22c55e",
  MARKER_GLOW: "#22c55e80",
} as const;


// Available map styles - 100% Vector, Free & Watermark-Free via OpenFreeMap
const MAP_STYLES: Record<string, maplibregl.StyleSpecification> = {
  // Dark Vector Style (clean midnight cyberpunk map, no API keys, no watermarks)
  dark: {
    version: 8 as const,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      'ofm': {
        type: 'vector' as const,
        url: 'https://tiles.openfreemap.org/planet'
      }
    },
    layers: [
      { id: 'bg', type: 'background' as const, paint: { 'background-color': '#0c1017' } },
      { id: 'lc-rock', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover', filter: ['in', 'class', 'rock', 'bare_rock', 'scree'] as any, paint: { 'fill-color': '#161b22' } },
      { id: 'lc-wood', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover', filter: ['in', 'class', 'wood', 'forest'] as any, paint: { 'fill-color': '#0d1a15' } },
      { id: 'lc-grass', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover', filter: ['in', 'class', 'grass', 'meadow', 'wetland', 'crop'] as any, paint: { 'fill-color': '#0e1d18' } },
      { id: 'lc-scrub', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover', filter: ['in', 'class', 'scrub', 'shrub'] as any, paint: { 'fill-color': '#0e1c17' } },
      { id: 'lc-sand', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover', filter: ['in', 'class', 'sand', 'beach'] as any, paint: { 'fill-color': '#1c1b16' } },
      { id: 'water', type: 'fill' as const, source: 'ofm', 'source-layer': 'water', paint: { 'fill-color': '#060a12', 'fill-antialias': true } },
      { id: 'waterway', type: 'line' as const, source: 'ofm', 'source-layer': 'waterway', paint: { 'line-color': '#060a12', 'line-width': 1.5 } },
      { id: 'lu-farm', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse', filter: ['in', 'class', 'farmland', 'farmyard', 'agriculture'] as any, paint: { 'fill-color': '#0e1d17' } },
      { id: 'lu-military', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse', filter: ['==', 'class', 'military'] as any, paint: { 'fill-color': '#1b1922' } },
      { id: 'lu-cemetery', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse', filter: ['==', 'class', 'cemetery'] as any, paint: { 'fill-color': '#121a17' } },
      { id: 'lu-residential', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse', filter: ['in', 'class', 'residential', 'commercial', 'industrial', 'retail', 'hospital', 'school', 'university', 'neighbourhood', 'suburb'] as any, paint: { 'fill-color': '#0c1017' } },
      { id: 'park', type: 'fill' as const, source: 'ofm', 'source-layer': 'park', paint: { 'fill-color': '#0e1f18' } },
      { id: 'aeroway-fill', type: 'fill' as const, source: 'ofm', 'source-layer': 'aeroway', minzoom: 11, filter: ['in', 'class', 'runway', 'taxiway'] as any, paint: { 'fill-color': '#181e28' } },
      { id: 'aeroway-line', type: 'line' as const, source: 'ofm', 'source-layer': 'aeroway', minzoom: 11, paint: { 'line-color': '#202836', 'line-width': 2 } },
      { id: 'building', type: 'fill' as const, source: 'ofm', 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': '#141a24', 'fill-outline-color': '#1f2737' } },
      { id: 'road-path', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 14, filter: ['in', 'class', 'path', 'track', 'footway', 'cycleway'] as any, layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const }, paint: { 'line-color': '#1e2636', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 14, 1.2, 16, 2.5, 18, 4.5] as any } },
      { id: 'road-service', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 13, filter: ['==', 'class', 'service'] as any, layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const }, paint: { 'line-color': '#232c3e', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 13, 1.5, 15, 3.8, 18, 7.0] as any } },
      { id: 'road-minor', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 12, filter: ['in', 'class', 'minor', 'street', 'street_limited', 'residential'] as any, layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const }, paint: { 'line-color': '#283347', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 12, 1.5, 14, 3.8, 16, 7.5, 18, 13.0] as any } },
      { id: 'road-secondary', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 10, filter: ['in', 'class', 'secondary', 'tertiary'] as any, layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const }, paint: { 'line-color': '#33415c', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 10, 1.5, 13, 3.8, 16, 9.5, 18, 16.0] as any } },
      { id: 'road-primary', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 8, filter: ['==', 'class', 'primary'] as any, layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const }, paint: { 'line-color': '#3e5072', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 8, 1.5, 11, 3.2, 14, 7.0, 16, 12.0, 18, 20.0] as any } },
      { id: 'road-trunk', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 6, filter: ['==', 'class', 'trunk'] as any, layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const }, paint: { 'line-color': '#475d86', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 6, 1.2, 9, 2.8, 13, 6.5, 16, 14.0, 18, 24.0] as any } },
      { id: 'road-motorway', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 4, filter: ['==', 'class', 'motorway'] as any, layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const }, paint: { 'line-color': '#5772a4', 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 4, 1.0, 8, 2.5, 12, 6.0, 16, 16.0, 18, 28.0] as any } },
      {
        id: 'label-road-minor', type: 'symbol' as const, source: 'ofm', 'source-layer': 'transportation_name',
        filter: ['in', 'class', 'minor', 'service', 'street', 'street_limited'] as any,
        layout: {
          'symbol-placement': 'line' as const,
          'text-field': ['get', 'name'] as any,
          'text-font': ['Noto Sans Bold'] as any,
          'text-size': 10,
          'text-max-angle': 30,
          'text-letter-spacing': 0.05,
          'text-padding': 2,
          'text-rotation-alignment': 'map' as const,
          'text-pitch-alignment': 'viewport' as const,
        } as any,
        paint: {
          'text-color': '#8b9bb4',
          'text-halo-color': '#0c1017',
          'text-halo-width': 2,
        } as any,
      },
      {
        id: 'label-road-secondary', type: 'symbol' as const, source: 'ofm', 'source-layer': 'transportation_name',
        filter: ['in', 'class', 'secondary', 'tertiary'] as any,
        layout: {
          'symbol-placement': 'line' as const,
          'text-field': ['get', 'name'] as any,
          'text-font': ['Noto Sans Bold'] as any,
          'text-size': 11,
          'text-max-angle': 30,
          'text-letter-spacing': 0.05,
          'text-padding': 2,
          'text-rotation-alignment': 'map' as const,
          'text-pitch-alignment': 'viewport' as const,
        } as any,
        paint: {
          'text-color': '#b0c4de',
          'text-halo-color': '#0c1017',
          'text-halo-width': 2,
        } as any,
      },
      {
        id: 'label-road-primary', type: 'symbol' as const, source: 'ofm', 'source-layer': 'transportation_name',
        filter: ['in', 'class', 'primary', 'trunk', 'motorway'] as any,
        layout: {
          'symbol-placement': 'line' as const,
          'text-field': ['get', 'name'] as any,
          'text-font': ['Noto Sans Bold'] as any,
          'text-size': 13,
          'text-max-angle': 30,
          'text-letter-spacing': 0.1,
          'text-padding': 2,
          'text-rotation-alignment': 'map' as const,
          'text-pitch-alignment': 'viewport' as const,
        } as any,
        paint: {
          'text-color': '#e2e8f0',
          'text-halo-color': '#0c1017',
          'text-halo-width': 2.5,
        } as any,
      },
      {
        id: 'label-places', type: 'symbol' as const, source: 'ofm', 'source-layer': 'place',
        filter: ['in', 'class', 'city', 'town', 'village', 'suburb', 'neighbourhood'] as any,
        layout: {
          'text-field': ['get', 'name'] as any,
          'text-font': ['Noto Sans Bold'] as any,
          'text-size': 12,
          'text-letter-spacing': 0.05,
        } as any,
        paint: {
          'text-color': '#f1f5f9',
          'text-halo-color': '#0c1017',
          'text-halo-width': 2,
        } as any,
      }
    ]
  } as any,

  // GTA 5 Style - Authentic GTA V color palette using free vector tiles
  // Colors based on the GTA V minimap: white city blocks, black roads, olive green terrain,
  // gray mountains, brown dirt, blue-gray water
  gta5: {
    version: 8 as const,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      'ofm': {
        type: 'vector' as const,
        url: 'https://tiles.openfreemap.org/planet'
      }
    },
    layers: [
      // Background defaults to URBAN color (white city blocks)
      // This prevents the green bleeding through un-mapped city blocks
      { id: 'bg', type: 'background' as const,
        paint: { 'background-color': '#d8d8d2' } },

      // Terrain base - paint green over the whole landmass (non-water areas)
      // Use landcover to identify explicitly natural/rural areas
      // Rock / bare mountain - medium gray (GTA V mountain color)
      { id: 'lc-rock', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover',
        filter: ['in', 'class', 'rock', 'bare_rock', 'scree'] as any,
        paint: { 'fill-color': '#7a7a7a' } },

      // Forest / woodland - dark forest green
      { id: 'lc-wood', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover',
        filter: ['in', 'class', 'wood', 'forest'] as any,
        paint: { 'fill-color': '#3a6830' } },

      // Grass / meadow / wetland - bright grass green
      { id: 'lc-grass', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover',
        filter: ['in', 'class', 'grass', 'meadow', 'wetland', 'crop'] as any,
        paint: { 'fill-color': '#5c9248' } },

      // Scrub / brushland - muted olive green
      { id: 'lc-scrub', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover',
        filter: ['in', 'class', 'scrub', 'shrub'] as any,
        paint: { 'fill-color': '#6a8e52' } },

      // Sandy beach / coastal sand - golden yellow
      { id: 'lc-sand', type: 'fill' as const, source: 'ofm', 'source-layer': 'landcover',
        filter: ['in', 'class', 'sand', 'beach'] as any,
        paint: { 'fill-color': '#c8a84b' } },

      // Water bodies - steel blue (like GTA V water)
      { id: 'water', type: 'fill' as const, source: 'ofm', 'source-layer': 'water',
        paint: { 'fill-color': '#527a99', 'fill-antialias': true } },

      // Waterways (rivers, streams)
      { id: 'waterway', type: 'line' as const, source: 'ofm', 'source-layer': 'waterway',
        paint: { 'line-color': '#527a99', 'line-width': 1.5 } },

      // Farmland - slightly lighter field green
      { id: 'lu-farm', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse',
        filter: ['in', 'class', 'farmland', 'farmyard', 'agriculture'] as any,
        paint: { 'fill-color': '#7a9e5e' } },

      // Military zones - khaki/tan
      { id: 'lu-military', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse',
        filter: ['==', 'class', 'military'] as any,
        paint: { 'fill-color': '#8a8870' } },

      // Cemetery - dark muted green
      { id: 'lu-cemetery', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse',
        filter: ['==', 'class', 'cemetery'] as any,
        paint: { 'fill-color': '#628050' } },

      // Residential/Commercial city blocks - matches background (redundant but explicit)
      { id: 'lu-residential', type: 'fill' as const, source: 'ofm', 'source-layer': 'landuse',
        filter: ['in', 'class', 'residential', 'commercial', 'industrial', 'retail', 'hospital', 'school', 'university', 'neighbourhood', 'suburb'] as any,
        paint: { 'fill-color': '#d8d8d2' } },

      // Parks within urban areas - medium green
      { id: 'park', type: 'fill' as const, source: 'ofm', 'source-layer': 'park',
        paint: { 'fill-color': '#5c9248' } },

      // Airport runways/taxiways - gray
      { id: 'aeroway-fill', type: 'fill' as const, source: 'ofm', 'source-layer': 'aeroway', minzoom: 11,
        filter: ['in', 'class', 'runway', 'taxiway'] as any,
        paint: { 'fill-color': '#888888' } },
      { id: 'aeroway-line', type: 'line' as const, source: 'ofm', 'source-layer': 'aeroway', minzoom: 11,
        paint: { 'line-color': '#888888', 'line-width': 2 } },

      // Render buildings below roads so street geometry & intersections stay crisp at all zoom levels
      { id: 'building', type: 'fill' as const, source: 'ofm', 'source-layer': 'building', minzoom: 13,
        paint: { 'fill-color': '#b6b3a9', 'fill-outline-color': '#8c897e' } },

      // Roads - paths/tracks
      { id: 'road-path', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 14,
        filter: ['in', 'class', 'path', 'track', 'footway', 'cycleway'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#64676e', 'line-dasharray': [2, 1.5], 'line-width': ['interpolate', ['exponential', 1.4], ['zoom'], 14, 1.0, 16, 2.0, 18, 3.6, 20, 5.5] as any } },

      // Roads - service/private drives (casing + fill)
      { id: 'road-service-casing', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 13,
        filter: ['==', 'class', 'service'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#181a1e', 'line-width': ['interpolate', ['exponential', 1.4], ['zoom'], 13, 2.0, 16, 5.5, 19, 10.5] as any } },
      { id: 'road-service', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 13,
        filter: ['==', 'class', 'service'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#494c54', 'line-width': ['interpolate', ['exponential', 1.4], ['zoom'], 13, 1.0, 16, 3.2, 19, 7.2] as any } },

      // Roads - minor streets (GTA V black curb + charcoal asphalt)
      { id: 'road-minor-casing', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 12,
        filter: ['in', 'class', 'minor', 'street', 'street_limited', 'residential'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#14161a', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 12, 2.2, 14, 5.0, 16, 10.0, 18, 17.5, 20, 26.0] as any } },
      { id: 'road-minor', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 12,
        filter: ['in', 'class', 'minor', 'street', 'street_limited', 'residential'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#3f434a', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 12, 1.1, 14, 3.0, 16, 7.0, 18, 13.5, 20, 21.0] as any } },

      // Roads - secondary / tertiary
      { id: 'road-secondary-casing', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 10,
        filter: ['in', 'class', 'secondary', 'tertiary'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#101215', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 10, 2.2, 13, 5.2, 16, 12.5, 18, 21.0, 20, 31.0] as any } },
      { id: 'road-secondary', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 10,
        filter: ['in', 'class', 'secondary', 'tertiary'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#32363c', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 10, 1.2, 13, 3.2, 16, 9.0, 18, 16.5, 20, 25.0] as any } },

      // Roads - primary arteries
      { id: 'road-primary-casing', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 8,
        filter: ['==', 'class', 'primary'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#0b0d10', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 8, 2.0, 11, 4.5, 14, 9.0, 16, 15.5, 18, 25.0, 20, 36.0] as any } },
      { id: 'road-primary', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 8,
        filter: ['==', 'class', 'primary'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#272a30', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 8, 1.0, 11, 2.8, 14, 6.2, 16, 11.5, 18, 19.5, 20, 29.0] as any } },

      // Roads - trunks & motorways
      { id: 'road-trunk-casing', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 6,
        filter: ['==', 'class', 'trunk'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#08090c', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 6, 1.8, 9, 3.8, 13, 9.0, 16, 17.5, 18, 28.0, 20, 40.0] as any } },
      { id: 'road-trunk', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 6,
        filter: ['==', 'class', 'trunk'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#202328', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 6, 1.0, 9, 2.2, 13, 6.0, 16, 13.0, 18, 22.0, 20, 32.0] as any } },

      { id: 'road-motorway-casing', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 4,
        filter: ['==', 'class', 'motorway'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#060709', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 4, 1.5, 8, 3.5, 12, 8.5, 16, 19.5, 18, 32.0, 20, 46.0] as any } },
      { id: 'road-motorway', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 4,
        filter: ['==', 'class', 'motorway'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#1c1f24', 'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 4, 0.9, 8, 2.0, 12, 5.5, 16, 15.0, 18, 25.0, 20, 37.0] as any } },

      { id: 'road-motorway-median', type: 'line' as const, source: 'ofm', 'source-layer': 'transportation', minzoom: 12,
        filter: ['in', 'class', 'motorway', 'trunk'] as any,
        layout: { 'line-join': 'round' as const, 'line-cap': 'round' as const },
        paint: { 'line-color': '#8f8459', 'line-width': ['interpolate', ['exponential', 1.3], ['zoom'], 12, 0.8, 16, 1.5, 19, 2.4] as any } },

      // ── LABELS ──────────────────────────────────────────────────────────────

      // Minor road names (streets, service roads) — White text with black stroke
      { id: 'label-road-minor', type: 'symbol' as const, source: 'ofm', 'source-layer': 'transportation_name',
        filter: ['in', 'class', 'minor', 'service', 'street', 'street_limited'] as any,
        layout: {
          'symbol-placement': 'line' as const,
          'symbol-spacing': 95,
          'text-field': ['get', 'name'] as any,
          'text-font': ['Noto Sans Bold'] as any,
          'text-size': 11,
          'text-max-angle': 30,
          'text-letter-spacing': 0.05,
          'text-padding': 2,
          'text-rotation-alignment': 'map' as const,
          'text-pitch-alignment': 'viewport' as const,
        } as any,
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': '#111111',
          'text-halo-width': 2.5,
        } as any,
      },

      // Secondary / tertiary road names — White text with black stroke
      { id: 'label-road-secondary', type: 'symbol' as const, source: 'ofm', 'source-layer': 'transportation_name',
        filter: ['in', 'class', 'secondary', 'tertiary'] as any,
        layout: {
          'symbol-placement': 'line' as const,
          'symbol-spacing': 100,
          'text-field': ['get', 'name'] as any,
          'text-font': ['Noto Sans Bold'] as any,
          'text-size': 12,
          'text-max-angle': 30,
          'text-letter-spacing': 0.05,
          'text-padding': 2,
          'text-rotation-alignment': 'map' as const,
          'text-pitch-alignment': 'viewport' as const,
        } as any,
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': '#0b0d10',
          'text-halo-width': 2.5,
        } as any,
      },

      // Primary / trunk / motorway road names — White text with black stroke
      { id: 'label-road-primary', type: 'symbol' as const, source: 'ofm', 'source-layer': 'transportation_name',
        filter: ['in', 'class', 'primary', 'trunk', 'motorway'] as any,
        layout: {
          'symbol-placement': 'line' as const,
          'symbol-spacing': 110,
          'text-field': ['get', 'name'] as any,
          'text-font': ['Noto Sans Bold'] as any,
          'text-size': 13,
          'text-max-angle': 30,
          'text-letter-spacing': 0.1,
          'text-padding': 2,
          'text-rotation-alignment': 'map' as const,
          'text-pitch-alignment': 'viewport' as const,
        } as any,
        paint: {
          'text-color': '#fef3c7',
          'text-halo-color': '#0b0d10',
          'text-halo-width': 2.8,
        } as any,
      },
    ]
  } as any
};


export default function MapLibreMinimap({
  lat,
  lon,
  isVisible,
  zoomLevel,
  customZoom,
  timezone,
  isNight,
  mapStyle = 'auto',
  shape = 'circle'
}: MapLibreMinimapProps) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const marker = useRef<maplibregl.Marker | null>(null);
  const [mapError, setMapError] = useState(false);
  const [mapLoaded, setMapLoaded] = useState(false);

  // Compute effective zoom level (prefer custom numeric zoom if set)
  const targetZoom = typeof customZoom === 'number' && !isNaN(customZoom) && customZoom > 0
    ? customZoom
    : (MINIMAP_CONFIG.ZOOM_LEVELS[zoomLevel] || MINIMAP_CONFIG.ZOOM_LEVELS.city);

  // Initialize map (only once when first visible)
  useEffect(() => {
    if (!mapContainer.current || map.current || !isVisible) return;

    // Reset position tracking when map is initialized
    prevPosition.current = null;
    lastUpdateTime.current = 0;

    // Check WebGL support
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) {
      console.warn('WebGL not supported, falling back to error state');
      setMapError(true);
      return;
    }

    // Determine which style to use (GTA 5 or Dark Vector)
    let styleToUse: any = MAP_STYLES.gta5; // Default to GTA 5 vector

    if (mapStyle === 'dark') {
      styleToUse = MAP_STYLES.dark;
    } else if (mapStyle === 'gta5' || mapStyle === 'gta' || mapStyle === 'standard') {
      styleToUse = MAP_STYLES.gta5;
    } else {
      // Auto mode (GTA 5 during daytime, Dark Vector at night)
      styleToUse = isNight ? MAP_STYLES.dark : MAP_STYLES.gta5;
    }

    // Initialize map
    try {
      map.current = new maplibregl.Map({
        container: mapContainer.current,
        style: styleToUse,
        center: [lon, lat],
        zoom: targetZoom,
        interactive: false, // Disable user interaction for overlay
        attributionControl: false,
        logoPosition: 'bottom-right'
      });

      // Add error handling
      map.current.on('error', (e) => {
        console.error('MapLibre error:', e);
        setMapError(true);
      });

      // Add load event
      map.current.on('load', () => {
        setMapLoaded(true);

        // Add marker
        const markerElement = document.createElement('div');
        markerElement.style.width = `${MINIMAP_CONFIG.MARKER_SIZE}px`;
        markerElement.style.height = `${MINIMAP_CONFIG.MARKER_SIZE}px`;
        markerElement.style.borderRadius = '50%';
        markerElement.style.backgroundColor = MINIMAP_CONFIG.MARKER_COLOR;
        markerElement.style.boxShadow = `0 0 8px ${MINIMAP_CONFIG.MARKER_GLOW}, 0 2px 4px rgba(0,0,0,0.3)`;
        markerElement.style.border = '2px solid white';
        markerElement.style.zIndex = '2';

        marker.current = new maplibregl.Marker({
          element: markerElement,
          anchor: 'center'
        })
          .setLngLat([lon, lat])
          .addTo(map.current!);
      });

    } catch (error) {
      console.error('Failed to initialize MapLibre:', error);
      setMapError(true);
    }

    // Cleanup
    return () => {
      setMapLoaded(false);
      lastAppliedStyleRef.current = '';
      if (marker.current) {
        marker.current.remove();
        marker.current = null;
      }
      if (map.current) {
        map.current.remove();
        map.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible]); // Only depend on isVisible - lat/lon/zoom intentionally omitted to prevent re-initialization

  // Resize MapLibre canvas whenever minimap dimensions change (e.g. minimapScale slider)
  useEffect(() => {
    const el = mapContainer.current;
    if (!el || !mapLoaded || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      try {
        map.current?.resize();
      } catch {}
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [mapLoaded]);

  // Track previous position to calculate movement distance
  const prevPosition = useRef<[number, number] | null>(null);
  const lastUpdateTime = useRef(0);
  const updateTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const targetZoomRef = useRef(targetZoom);
  useEffect(() => {
    targetZoomRef.current = targetZoom;
  }, [targetZoom]);
  const lastAppliedStyleRef = useRef<string>('');

  // Update map center and marker position efficiently
  useEffect(() => {
    if (!map.current || !marker.current || !mapLoaded) return;

    // Throttle updates to prevent excessive map operations (max once per 500ms)
    const now = Date.now();
    const timeSinceLastUpdate = now - lastUpdateTime.current;
    const THROTTLE_MS = 500; // Minimum time between map updates

    // Clear any pending update
    if (updateTimeoutRef.current) {
      clearTimeout(updateTimeoutRef.current);
      updateTimeoutRef.current = null;
    }

    // Calculate movement distance if we have a previous position
    const MIN_PAN_DISTANCE = 100;
    const shouldUpdateNow = timeSinceLastUpdate >= THROTTLE_MS;

    const updateMap = () => {
      try {
        // Recalculate movement distance at update time (in case position changed)
        let currentMovementDistance = Infinity;
        if (prevPosition.current) {
          const [prevLon, prevLat] = prevPosition.current;
          const R = 6371000; // Earth radius in meters
          const dLat = (lat - prevLat) * Math.PI / 180;
          const dLon = (lon - prevLon) * Math.PI / 180;
          const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(prevLat * Math.PI / 180) * Math.cos(lat * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
          const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
          currentMovementDistance = R * c;
        }

        // Always pan map to keep marker centered at [lon, lat]
        // Marker stays fixed in center, only map moves
        // For small movements, use shorter/faster animation to reduce visual impact
        const animationDuration = currentMovementDistance > MIN_PAN_DISTANCE ? 800 : 300;

        map.current!.easeTo({
          center: [lon, lat], // Pan map to keep marker centered without fighting zoom updates
          zoom: targetZoomRef.current,
          duration: animationDuration,
          easing: (t) => t * (2 - t) // ease-out function
        });

        // Marker position matches map center, so it stays centered
        // We still update it to ensure it's at the exact coordinates
        marker.current!.setLngLat([lon, lat]);

        // Update previous position and timestamp
        prevPosition.current = [lon, lat];
        lastUpdateTime.current = Date.now();
      } catch (error) {
        console.error('Failed to update map position:', error);
      }
    };

    if (shouldUpdateNow) {
      // Update immediately if enough time has passed
      updateMap();
    } else {
      // Schedule update after throttle period
      updateTimeoutRef.current = setTimeout(updateMap, THROTTLE_MS - timeSinceLastUpdate);
    }

    // Cleanup timeout on unmount
    return () => {
      if (updateTimeoutRef.current) {
        clearTimeout(updateTimeoutRef.current);
        updateTimeoutRef.current = null;
      }
    };
  }, [lat, lon, mapLoaded]);

  // Update zoom level when zoom level setting or customZoom slider changes (with smooth animation)
  useEffect(() => {
    if (!map.current || !mapLoaded) return;

    try {
      map.current.easeTo({
        zoom: targetZoom,
        duration: 400, // smooth zoom transition
        easing: (t) => t * (2 - t)
      });
    } catch (error) {
      console.error('Failed to update map zoom:', error);
    }
  }, [targetZoom, zoomLevel, customZoom, mapLoaded]);

  // Handle style changes (night/day or manual selection)
  useEffect(() => {
    if (!map.current || !mapLoaded) return;

    const resolvedStyleKey =
      mapStyle === 'dark' ? 'dark' :
      (mapStyle === 'gta5' || mapStyle === 'gta' || mapStyle === 'standard') ? 'gta5' :
      (isNight ? 'dark' : 'gta5');

    if (lastAppliedStyleRef.current === resolvedStyleKey) return;
    lastAppliedStyleRef.current = resolvedStyleKey;

    const styleToUse: any = resolvedStyleKey === 'dark' ? MAP_STYLES.dark : MAP_STYLES.gta5;

    try {
      map.current.setStyle(styleToUse);
    } catch (error) {
      console.error('Failed to update map style:', error);
    }
  }, [isNight, mapStyle, mapLoaded]);

  if (!isVisible) return null;

  if (mapError) {
    return (
      <div
        style={{
          width: "100%",
          height: "100%",
          borderRadius: shape === 'square' ? "14px" : "50%",
          overflow: "hidden",
          position: "relative",
          background: "#f8fafc",
          border: "2px solid rgba(255, 255, 255, 0.9)",
          boxShadow: "0 2px 4px rgba(0, 0, 0, 0.2)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div style={{ textAlign: 'center', color: '#64748b' }}>
          <div style={{ fontSize: '2rem', marginBottom: '0.5rem' }}>🗺️</div>
          <div style={{ fontSize: '0.875rem' }}>Map unavailable</div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={mapContainer}
      style={{
        width: "100%",
        height: "100%",
        borderRadius: shape === 'square' ? "14px" : "50%",
        overflow: "hidden",
        position: "relative",
        background: "#0c1017",
        border: "2px solid rgba(255, 255, 255, 0.9)",
        boxShadow: "0 2px 4px rgba(0, 0, 0, 0.2)",
        transform: "translateZ(0)",
        outline: "none",
        WebkitFontSmoothing: "antialiased",
        MozOsxFontSmoothing: "grayscale",
        filter: "none"
      }}
    />
  );
}
