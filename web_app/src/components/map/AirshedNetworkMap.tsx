/**
 * AirshedNetworkMap — Operational Atmospheric Console with Native MapLibre Layers.
 *
 * Layers (bottom → top):
 *  1. Cluster Envelopes     — smoothed convex-hull basin polygons per airshed regime
 *  2. WeatherLab Raster     — IDW-interpolated regional pollution field
 *  3. Bézier Transport      — clean curved streamlines with midpoint ETA badges
 *  4. Station Pins & Badges — visual triage pins, breathing hazard rings & text pills
 *  5. Cascade Pulses        — animated particles along active causal edges
 *  6. WindParticleCanvas    — gentle 60 FPS wind particle stream overlay (Canvas)
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';

maplibregl.setWorkerUrl(maplibreWorkerUrl);
import { useAirshedStore } from '../../store/airshedStore';
import type { AirshedNetworkPayload, AirshedTimeStep, CityNodeStatus } from '../../types/airshed';
import { cityLabel, clusterColor, formatEta } from '../../lib/airshedSelectors';
import { createBezierStreamline, createClusterEnvelope } from '../../utils/geoSplines';
import WindParticleCanvas from './WindParticleCanvas';
import {
    addWeatherLabLayer,
    updateWeatherLabImage,
    setWeatherLabVisibility,
} from './WeatherLabRasterLayer';

// ── GeoJSON helpers ───────────────────────────────────────────────────────────
type FC = {
    type: 'FeatureCollection';
    features: Array<{
        type: 'Feature';
        properties: Record<string, string | number>;
        geometry:
        | { type: 'Point'; coordinates: [number, number] }
        | { type: 'LineString'; coordinates: [number, number][] }
        | { type: 'Polygon'; coordinates: [number, number][][] };
    }>;
};

const emptyFC = (): FC => ({ type: 'FeatureCollection', features: [] });

const interpolate = (
    src: [number, number], tgt: [number, number], p: number,
): [number, number] => [src[0] + p * (tgt[0] - src[0]), src[1] + p * (tgt[1] - src[1])];

const hexToRgba = (hex: string, a: number) => {
    const h = hex.replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

const metricValue = (node: CityNodeStatus, metric: string) => {
    if (metric === 'us_aqi') return node.us_aqi ?? 0;
    if (metric === 'pm2_5') return node.pm2_5 ?? 0;
    if (metric === 'nitrogen_dioxide') return node.nitrogen_dioxide ?? (node as any).no2 ?? 0;
    return node.chhi_score ?? 0;
};

function distKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
    const dLat = (lat2 - lat1) * (Math.PI / 180);
    const dLon = (lon2 - lon1) * (Math.PI / 180);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return 6371 * c;
}

// Helper function to return severity color based purely on the active metric value
export function getSeverityColor(val: number, metric: string): { bg: string; border: string } {
    if (metric === 'chhi_score') {
        if (val > 75) return { bg: 'rgba(192, 0, 0, 0.85)', border: '#c00000' };
        if (val > 50) return { bg: 'rgba(230, 126, 34, 0.80)', border: '#e67e22' };
        if (val > 25) return { bg: 'rgba(243, 156, 18, 0.70)', border: '#f39c12' };
        return { bg: 'rgba(39, 174, 96, 0.75)', border: '#27ae60' };
    }
    if (metric === 'pm2_5') {
        if (val > 120) return { bg: 'rgba(192, 0, 0, 0.85)', border: '#c00000' };
        if (val > 60) return { bg: 'rgba(230, 126, 34, 0.80)', border: '#e67e22' };
        if (val > 30) return { bg: 'rgba(243, 156, 18, 0.70)', border: '#f39c12' };
        return { bg: 'rgba(39, 174, 96, 0.75)', border: '#27ae60' };
    }
    if (metric === 'nitrogen_dioxide') {
        if (val > 80) return { bg: 'rgba(192, 0, 0, 0.85)', border: '#c00000' };
        if (val > 40) return { bg: 'rgba(230, 126, 34, 0.80)', border: '#e67e22' };
        if (val > 20) return { bg: 'rgba(243, 156, 18, 0.70)', border: '#f39c12' };
        return { bg: 'rgba(39, 174, 96, 0.75)', border: '#27ae60' };
    }
    // AQI (0-50 Good, 51-100 Moderate, 101-150 Unhealthy, 150+ Severe)
    if (val > 150) return { bg: 'rgba(192, 0, 0, 0.85)', border: '#c00000' };
    if (val > 100) return { bg: 'rgba(230, 126, 34, 0.80)', border: '#e67e22' };
    if (val > 50) return { bg: 'rgba(243, 156, 18, 0.70)', border: '#f39c12' };
    return { bg: 'rgba(39, 174, 96, 0.75)', border: '#27ae60' };
}

// ── Layer builder ─────────────────────────────────────────────────────────────
const buildLayers = (
    payload: AirshedNetworkPayload,
    step: AirshedTimeStep,
    clusterFilter: number | null,
    metric: string,
): { envelopes: FC; pins: FC; edges: FC; pulses: FC; edgeBadges: FC } => {

    const coords = new Map<string, [number, number]>();
    const visible = Object.entries(step.nodes).filter(
        ([, n]) => clusterFilter === null || n.cluster_id === clusterFilter,
    );
    visible.forEach(([id, n]) => coords.set(id, [n.longitude, n.latitude]));

    // ── 1. Cluster Envelopes (dynamically tinted by active metric severity) ────
    const clusterMap = new Map<number, { pts: [number, number][]; vals: number[] }>();
    for (const [, n] of visible) {
        const cid = n.cluster_id;
        if (!clusterMap.has(cid)) clusterMap.set(cid, { pts: [], vals: [] });
        clusterMap.get(cid)!.pts.push([n.longitude, n.latitude]);
        if (n.data_available !== false) {
            clusterMap.get(cid)!.vals.push(metricValue(n, metric));
        }
    }

    const envelopes: FC = {
        type: 'FeatureCollection',
        features: Array.from(clusterMap.entries()).map(([cid, data]) => {
            const ring = createClusterEnvelope(data.pts, 1.5);
            const avgVal = data.vals.length ? data.vals.reduce((a, b) => a + b, 0) / data.vals.length : 0;
            const sev = getSeverityColor(avgVal, metric);
            const col = sev.border;
            return {
                type: 'Feature',
                properties: {
                    cluster_id: cid,
                    fill: hexToRgba(col, 0.12),
                    stroke: hexToRgba(col, 0.40),
                    color: col,
                    active: clusterFilter === cid ? 1 : 0,
                },
                geometry: { type: 'Polygon', coordinates: [ring] },
            };
        }),
    };

    // ── 2. Bézier causal edges & Corridor Midpoint Status Badges ──────────────
    const edgeFeatures: FC['features'] = [];
    const edgeBadgeFeatures: FC['features'] = [];

    const filteredEdges = payload.causal_edges.filter((e) => {
        if (!coords.has(e.source_node) || !coords.has(e.target_node)) return false;
        return clusterFilter === null || e.cluster_id === clusterFilter;
    });

    filteredEdges.forEach((e) => {
        const srcNode = step.nodes[e.source_node];
        const tgtNode = step.nodes[e.target_node];
        if (!srcNode || !tgtNode) return;

        const src = coords.get(e.source_node)!;
        const tgt = coords.get(e.target_node)!;

        const dist = Math.hypot(tgt[0] - src[0], tgt[1] - src[1]);
        const pts = createBezierStreamline(src, tgt, dist * 0.22, e.corridor_bearing_deg ?? 0);

        const edgeColor = clusterColor(e.cluster_id, payload);
        const edgeWeight = Math.max(0.2, Math.min(1.0, Math.abs(e.correlation_coefficient)));

        edgeFeatures.push({
            type: 'Feature',
            properties: {
                color: edgeColor,
                weight: edgeWeight,
            },
            geometry: { type: 'LineString', coordinates: pts },
        });

        // Compute midpoint ETA badge
        const realDistKm = distKm(srcNode.longitude, srcNode.latitude, tgtNode.longitude, tgtNode.latitude);
        const avgWindSpeed = Math.max(6, ((srcNode.wind_speed ?? 6) + (tgtNode.wind_speed ?? 6)) / 2);
        const etaHours = Math.round(realDistKm / avgWindSpeed);
        const midPt = pts[Math.floor(pts.length / 2)] ?? interpolate(src, tgt, 0.5);

        edgeBadgeFeatures.push({
            type: 'Feature',
            properties: {
                badgeText: `${e.source_node} ──[ ${Math.round(avgWindSpeed)} km/h • ETA: ${etaHours}h ]──► ${e.target_node}`,
            },
            geometry: { type: 'Point', coordinates: midPt },
        });
    });

    const edges: FC = { type: 'FeatureCollection', features: edgeFeatures };
    const edgeBadges: FC = { type: 'FeatureCollection', features: edgeBadgeFeatures };

    // ── 3. Station Pins & Atmospheric Halos Source ────────────────────────────
    const pins: FC = {
        type: 'FeatureCollection',
        features: visible.map(([id, n]) => {
            const isAvail = n.data_available !== false && n.pm2_5 !== null && n.pm2_5 !== undefined;
            const val = isAvail ? Math.round(metricValue(n, metric)) : 0;
            const sev = isAvail ? getSeverityColor(val, metric) : { bg: 'rgba(107, 114, 128, 0.4)', border: '#6b7280' };

            let severityClass = 0;
            if (!isAvail) {
                severityClass = 0;
            } else if (metric === 'chhi_score') {
                if (val > 50) severityClass = 2;
                else if (val > 25) severityClass = 1;
            } else {
                if (val > 100) severityClass = 2;
                else if (val > 50) severityClass = 1;
            }

            return {
                type: 'Feature',
                properties: {
                    id,
                    name: n.city_name,
                    cluster_id: n.cluster_id,
                    color: sev.border, // Dynamic risk severity color (inner dot)
                    ring: sev.border,  // Dynamic risk severity color (border ring)
                    value: isAvail && val !== null ? val : 0,
                    chhi_score: isAvail && n.chhi_score !== null ? n.chhi_score : 0,
                    trigger: isAvail && n.is_trigger_active ? 1 : 0,
                    wind_dir: n.wind_dir ?? 0,
                    wind_speed: n.wind_speed ?? 0,
                    severityClass,
                    data_available: isAvail ? 1 : 0,
                },
                geometry: { type: 'Point', coordinates: [n.longitude, n.latitude] },
            };
        }),
    };

    // ── 4. Cascade pulses ──────────────────────────────────────────────────────
    const pulses: FC = {
        type: 'FeatureCollection',
        features: step.active_cascade_pulses
        .filter((p) => p.confidence_pct > 0 && coords.has(p.source_node) && coords.has(p.target_node))
            .map((p) => ({
                type: 'Feature',
                properties: { id: p.pulse_id, confidence: p.confidence_pct },
                geometry: {
                    type: 'Point',
                    coordinates: interpolate(
                        coords.get(p.source_node)!, coords.get(p.target_node)!, p.progress_ratio,
                    ),
                },
            })),
    };

    return { envelopes, pins, edges, pulses, edgeBadges };
};

// ── Component ─────────────────────────────────────────────────────────────────
export default function AirshedNetworkMap() {
    const mapContainer = useRef<HTMLDivElement>(null);
    const map = useRef<maplibregl.Map | null>(null);
    const markers = useRef<maplibregl.Marker[]>([]);
    const pulseT = useRef(0);
    const raf = useRef<number>(0);
    const [mapReady, setMapReady] = useState(false);

    const payload = useAirshedStore((s) => s.payload);
    const selectedSubStep = useAirshedStore((s) => s.selectedSubStep);
    const selectedClusterFilter = useAirshedStore((s) => s.selectedClusterFilter);
    const selectedMetric = useAirshedStore((s) => s.selectedMetric);
    const layerVisibility = useAirshedStore((s) => s.layerVisibility);
    const setCityId = useAirshedStore((s) => s.setCityId);

    const step = payload?.time_steps[selectedSubStep] ?? payload?.time_steps[0];

    const geo = useMemo(() => {
        if (!payload || !step)
            return { envelopes: emptyFC(), pins: emptyFC(), edges: emptyFC(), pulses: emptyFC(), edgeBadges: emptyFC() };
        return buildLayers(payload, step, selectedClusterFilter, selectedMetric);
    }, [payload, step, selectedClusterFilter, selectedMetric]);

    // ── Init map once ──────────────────────────────────────────────────────────
    useEffect(() => {
        if (!mapContainer.current || map.current) return;

        const instance = new maplibregl.Map({
            container: mapContainer.current,
            style: 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
            center: [78.9629, 22.5937],
            zoom: 4.8,
            pitch: 18,
            attributionControl: false,
        });
        map.current = instance;
        instance.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
        instance.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');

        instance.on('load', () => {
            // Force correct dimensions after layout settles
            instance.resize();

            // Stay correct on any future window resize
            const ro = new ResizeObserver(() => instance.resize());
            if (mapContainer.current) ro.observe(mapContainer.current);

            instance.addSource('envelopes', { type: 'geojson', data: emptyFC() });
            instance.addSource('edges', { type: 'geojson', data: emptyFC() });
            instance.addSource('edge-badges', { type: 'geojson', data: emptyFC() });
            instance.addSource('pins', { type: 'geojson', data: emptyFC() });
            instance.addSource('pulses', { type: 'geojson', data: emptyFC() });

            // ── Layer 1: Cluster envelopes (Airshed Regimes) ─────────────────────
            instance.addLayer({
                id: 'envelope-fill', type: 'fill', source: 'envelopes',
                paint: {
                    'fill-color': ['get', 'color'],
                    'fill-opacity': 0.16,
                },
            });
            instance.addLayer({
                id: 'envelope-glow', type: 'line', source: 'envelopes',
                paint: {
                    'line-color': ['get', 'color'],
                    'line-width': 2,
                    'line-opacity': 0.50,
                },
            });

            // ── Layer 2: Bézier Streamlines ───────────────────────────────────────
            instance.addLayer({
                id: 'edges-glow', type: 'line', source: 'edges',
                paint: {
                    'line-color': ['get', 'color'],
                    'line-width': 2,
                    'line-opacity': 0.25,
                },
            });
            instance.addLayer({
                id: 'edges-core', type: 'line', source: 'edges',
                paint: {
                    'line-color': ['get', 'color'],
                    'line-width': 1.5,
                    'line-opacity': 0.35,
                },
            });

            // ── Layer 3b: Conduit Status Badges ──────────────────────────────────
            instance.addLayer({
                id: 'edge-badge-labels', type: 'symbol', source: 'edge-badges',
                minzoom: 7,
                layout: {
                    'text-field': ['get', 'badgeText'],
                    'text-size': 9,
                    'text-font': ['Noto Sans Regular'],
                    'text-allow-overlap': false,
                    'text-ignore-placement': false,
                },
                paint: {
                    'text-color': '#38bdf8',
                    'text-halo-color': '#090909',
                    'text-halo-width': 1.8,
                },
            });

            // ── Layer 4 (base): WeatherLab cloud/smog raster — sits BELOW pins ────
            // Registered here so all pin/label layers draw on top of it.
            addWeatherLabLayer(instance);

            // ── Layer 4: Station Pins & Badges ────────────────────────────────────
            instance.addLayer({
                id: 'pin-rings', type: 'circle', source: 'pins',
                paint: {
                    'circle-radius': 6,
                    'circle-color': 'rgba(0,0,0,0)',
                    'circle-stroke-width': 1,
                    'circle-stroke-color': ['get', 'ring'],
                    'circle-opacity': 0,
                    'circle-stroke-opacity': 0.50,
                },
            });
            instance.addLayer({
                id: 'pin-cores', type: 'circle', source: 'pins',
                paint: {
                    'circle-radius': 4,
                    'circle-color': ['get', 'color'],
                    'circle-stroke-width': 1,
                    'circle-stroke-color': '#1a1a1a',
                },
            });
            // ── Value badge — shows the metric number floating above the dot ────────
            instance.addLayer({
                id: 'pin-values', type: 'symbol', source: 'pins',
                minzoom: 5,
                layout: {
                    'text-field': ['case', ['==', ['get', 'data_available'], 1],
                        ['to-string', ['get', 'value']],
                        '—',
                    ],
                    'text-size': 10,
                    'text-offset': [0, -1.4],
                    'text-anchor': 'bottom',
                    'text-font': ['Noto Sans Bold'],
                    'text-allow-overlap': false,
                    'text-ignore-placement': false,
                },
                paint: {
                    'text-color': ['get', 'color'],
                    'text-halo-color': '#060606',
                    'text-halo-width': 1.8,
                },
            });
            instance.addLayer({
                id: 'pin-labels', type: 'symbol', source: 'pins',
                layout: {
                    'text-field': ['get', 'name'],
                    'text-size': 10,
                    'text-offset': [0, 1.3],
                    'text-anchor': 'top',
                    'text-font': ['Noto Sans Regular'],
                    'text-allow-overlap': false,
                    'text-ignore-placement': false,
                },
                paint: {
                    'text-color': '#e5e5e5',
                    'text-halo-color': '#0a0a0a',
                    'text-halo-width': 1.6,
                },
            });

            // ── Layer 5: Cascade pulse particles ──────────────────────────────────
            instance.addLayer({
                id: 'cascade-pulses', type: 'circle', source: 'pulses',
                paint: {
                    'circle-radius': 4,
                    'circle-color': '#e67e22',
                    'circle-stroke-width': 1,
                    'circle-stroke-color': '#c00000',
                    'circle-opacity': 0.80,
                },
            });

            // ── Interactivity ──────────────────────────────────────────────────────
            instance.on('click', 'pin-cores', (e) => {
                const id = e.features?.[0]?.properties?.id as string | undefined;
                if (id) setCityId(id);
            });
            instance.on('mouseenter', 'pin-cores', () => { instance.getCanvas().style.cursor = 'pointer'; });
            instance.on('mouseleave', 'pin-cores', () => { instance.getCanvas().style.cursor = ''; });

            // ── Pulse animation loop ───────────────────────────────────────────────
            const tick = () => {
                pulseT.current += 0.042;
                const t = pulseT.current;
                if (instance.getLayer('edges-core')) {
                    instance.setPaintProperty('edges-core', 'line-opacity', 0.25 + 0.10 * Math.sin(t));
                    instance.setPaintProperty('cascade-pulses', 'circle-radius',
                        3 + 1 * (0.5 + 0.5 * Math.sin(t * 2)));
                }
                raf.current = requestAnimationFrame(tick);
            };
            raf.current = requestAnimationFrame(tick);

            setMapReady(true);
        });

        return () => {
            cancelAnimationFrame(raf.current);
            instance.remove();
            map.current = null;
            setMapReady(false);
        };
    }, [setCityId]);

    // ── Update all sources when geo changes ───────────────────────────────────
    useEffect(() => {
        const instance = map.current;
        if (!instance) return;

        const apply = () => {
            if (!instance.getSource('pins')) return;
            const setData = (id: string, data: FC) => {
                (instance.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data as never);
            };
            setData('envelopes', geo.envelopes);
            setData('pins', geo.pins);
            setData('edges', geo.edges);
            setData('edge-badges', geo.edgeBadges);
            setData('pulses', geo.pulses);
        };

        if (instance.isStyleLoaded() && instance.getSource('pins')) {
            apply(); return;
        }
        if (instance.isStyleLoaded()) {
            const onSD = () => { if (instance.getSource('pins')) { apply(); instance.off('sourcedata', onSD); } };
            instance.on('sourcedata', onSD);
            return () => { instance.off('sourcedata', onSD); };
        }
        const onLoad = () => apply();
        instance.once('load', onLoad);
        return () => { instance.off('load', onLoad); };
    }, [geo]);

    // ── Timeline reactivity (WeatherLab raster update) ────────────────────────
    useEffect(() => {
        if (!map.current || !payload?.time_steps) return;

        const currentStep = payload.time_steps[selectedSubStep];
        if (!currentStep) return;

        // Only update the WeatherLab raster when cloud field is visible
        if (layerVisibility.cloudField) {
            updateWeatherLabImage(map.current, currentStep.nodes, selectedMetric);
        }
    }, [selectedSubStep, selectedMetric, payload, layerVisibility.cloudField]);

    // ── Layer visibility ──────────────────────────────────────────────────────
    useEffect(() => {
        const instance = map.current;
        if (!instance?.isStyleLoaded()) return;
        const vis = (id: string, on: boolean) => {
            if (instance.getLayer(id)) instance.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
        };

        // When cloudField is toggled on, push a fresh render immediately
        if (layerVisibility.cloudField && step) {
            updateWeatherLabImage(instance, step.nodes, selectedMetric);
        }
        setWeatherLabVisibility(instance, layerVisibility.cloudField ?? false);

        vis('edges-glow', layerVisibility.edges);
        vis('edges-core', layerVisibility.edges);
        vis('edge-badge-labels', layerVisibility.edges);
        vis('cascade-pulses', layerVisibility.pulses);
        vis('envelope-fill', layerVisibility.plumes);
        vis('envelope-glow', layerVisibility.plumes);
        vis('pin-rings', layerVisibility.pins);
        vis('pin-cores', layerVisibility.pins);
        vis('pin-values', layerVisibility.pins);
        vis('pin-labels', layerVisibility.pins);
    }, [layerVisibility, step, selectedMetric]);

    // ── Incoming cascade warning markers ──────────────────────────────────────
    useEffect(() => {
        markers.current.forEach((m) => m.remove());
        markers.current = [];
        const instance = map.current;
        if (!instance || !step || !payload) return;

        const incomingByTarget = new Map<string, typeof step.active_cascade_pulses>();
        step.active_cascade_pulses.forEach((pulse) => {
            if (pulse.confidence_pct <= 0) return;
            const incoming = incomingByTarget.get(pulse.target_node) ?? [];
            incoming.push(pulse);
            incomingByTarget.set(pulse.target_node, incoming);
        });

        incomingByTarget.forEach((incoming, targetId) => {
            const targetNode = step.nodes[targetId];
            if (!targetNode) return;

            const el = document.createElement('button');
            el.type = 'button';
            el.className = 'cascade-warning-marker';
            el.setAttribute(
                'aria-label',
                `Incoming cascade warning for ${targetNode.city_name}. Click for source and arrival time.`,
            );
            el.innerHTML = `
                <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 2.5 22 20H2L12 2.5Z" fill="#f97316" stroke="#fff7ed" stroke-width="1.5"/>
                    <path d="M12 7.5v7" fill="none" stroke="#171717" stroke-width="2" stroke-linecap="round"/>
                    <circle cx="12" cy="17.8" r="1.1" fill="#171717"/>
                </svg>
            `;

            const marker = new maplibregl.Marker({
                element: el,
                anchor: 'bottom',
                offset: [0, -10],
            }).setLngLat([targetNode.longitude, targetNode.latitude]);

            el.addEventListener('click', (event) => {
                event.stopPropagation();
                setCityId(targetId);

                const popup = new maplibregl.Popup({
                    closeButton: true,
                    closeOnClick: false,
                    offset: 16,
                    className: 'cascade-warning-popup',
                    maxWidth: '280px',
                }).setLngLat([targetNode.longitude, targetNode.latitude]);

                const popupEl = document.createElement('div');
                popupEl.className = 'cascade-popup-content';

                const title = document.createElement('strong');
                title.textContent = `Incoming cascade: ${targetNode.city_name}`;
                popupEl.appendChild(title);

                incoming.forEach((pulse) => {
                    const sourceNode = step.nodes[pulse.source_node];
                    const row = document.createElement('div');
                    row.className = 'cascade-popup-row';

                    const source = document.createElement('span');
                    source.textContent = `From ${cityLabel(pulse.source_node, sourceNode)}`;
                    const time = document.createElement('span');
                    time.textContent = `Arrival ${formatEta(pulse.estimated_arrival_ist)}`;
                    const confidence = document.createElement('span');
                    confidence.textContent = `${pulse.confidence_pct.toFixed(1)}% confidence`;

                    row.append(source, time, confidence);
                    popupEl.appendChild(row);
                });

                popup.setDOMContent(popupEl).addTo(instance);
            });

            marker.addTo(instance);
            markers.current.push(marker);
        });
    }, [payload, step, setCityId]);

    return (
        <div style={{ position: 'relative', width: '100%', height: '100%' }} className="absolute inset-0 w-full h-full">
            {/* MapLibre canvas */}
            <div ref={mapContainer} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />

            {/* Wind particle canvas overlay — toggleable via layerVisibility.plumes */}
            {mapReady && map.current && step && (
                <WindParticleCanvas
                    mapInstance={map.current}
                    nodes={step.nodes}
                    visible={layerVisibility.plumes}
                />
            )}
        </div>
    );
}
