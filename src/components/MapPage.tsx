import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MapContainer, TileLayer, useMap, useMapEvents } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import {
	Box,
	Button,
	Checkbox,
	Chip,
	Collapse,
	Dialog,
	DialogActions,
	DialogContent,
	DialogTitle,
	IconButton,
	InputAdornment,
	Paper,
	Switch,
	TextField,
	ToggleButton,
	ToggleButtonGroup,
	Tooltip,
	Typography
} from '@mui/material'
import SearchIcon from '@mui/icons-material/Search'
import SettingsIcon from '@mui/icons-material/SettingsOutlined'
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import CloseIcon from '@mui/icons-material/Close'
import MyLocationIcon from '@mui/icons-material/MyLocation'
import { getPal, pals } from '../data/gamedata'
import { isCollectibleLayer } from '../data/collectibles'
import { CATEGORY_NAMES, CATEGORY_ORDER, HABITAT, CLICK_ONLY_LOOT, isLootLayer, layerPoints, LOOT_DEFAULT_MINUTES, MAP_SIZE, mapLayers, palHabitat, pixelToIngame, worldToPixel, type MapIndex, type MapLayer } from '../data/map'
import { CATCH_TARGET } from '../data/paldeck'
import { REGIONS, regionName, spawnRegions } from '../data/regions'
import { lootReadyAt, useActions, useStoreSelect, type LootState } from '../state/store'
import { useBridge, useLiveValue, useWildPals } from '../state/bridge'
import { groupWildPals, type WildGroup } from '../state/wildpals'
import { describeReady, useMinuteTick } from '../state/loot'
import { theme } from '../theme'
import { PalAvatar } from './bits'
import { PalPicker } from './pickers'

export const asset = (file: string) => `${import.meta.env.BASE_URL}${file}`

// Leaflet's simple CRS: at zoom 0 the 512 px top tile spans 512 map units, so an 8192 image pixel
// is 1/16 of a unit. Latitude runs up, so image rows are negated.
const UNIT = MAP_SIZE / 512
export const toLatLng = (px: number, py: number): L.LatLngTuple => [-py / UNIT, px / UNIT]
export const BOUNDS: L.LatLngBoundsExpression = [
	[-512, 0],
	[0, 512]
]

const HABITAT_COLORS = { day: '#f0c35c', night: '#8f8cf0', both: '#5cc8f0', alpha: '#f07a7a' }

const iconImages = new Map<string, HTMLImageElement>()
function iconImage(name: string): HTMLImageElement {
	let img = iconImages.get(name)
	if (!img) {
		img = new Image()
		img.src = asset(`map/icons/${name}`)
		iconImages.set(name, img)
	}
	return img
}

/** A marker the canvas renderer draws as an image; thousands stay smooth, unlike DOM markers */
const IconMarker = L.CircleMarker.extend({
	_updatePath(
		this: L.CircleMarker & { _renderer: { _ctx: CanvasRenderingContext2D; _drawing: boolean }; _point: L.Point; _map: L.Map; options: { image?: HTMLImageElement; dim?: boolean } }
	) {
		// Leaflet also calls this outside a redraw pass; only paint during one, as its own circles do
		if (!this._renderer._drawing) return
		const img = this.options.image
		if (!img) return
		if (!img.complete) {
			// Repaint once the icon arrives
			img.addEventListener('load', () => this.redraw(), { once: true })
			return
		}
		if (!img.naturalWidth) return
		const zoom = this._map.getZoom()
		const size = zoom <= 0 ? 12 : zoom <= 1 ? 16 : zoom <= 2 ? 20 : 26
		const ctx = this._renderer._ctx
		if (this.options.dim) {
			// Looted and waiting to come back
			ctx.save()
			ctx.globalAlpha = 0.35
			ctx.filter = 'grayscale(1)'
		}
		ctx.drawImage(img, this._point.x - size / 2, this._point.y - size / 2, size, size)
		if (this.options.dim) ctx.restore()
	}
}) as unknown as new (latlng: L.LatLngExpression, options: L.CircleMarkerOptions & { image?: HTMLImageElement; dim?: boolean }) => L.CircleMarker

/**
 * One marker layer. Lootable spots on cooldown are greyed out (Map tab) or left out entirely
 * (`hideLooted`, for the minimap); `onLootClick` lets the Map tab mark or reset them by hand.
 */
export function LayerMarkers({
	layer,
	map,
	hideLooted,
	onLootClick
}: {
	layer: MapLayer
	map: MapIndex
	hideLooted?: boolean
	onLootClick?: (key: string, looted: boolean) => void
}) {
	const leaflet = useMap()
	const loot = useStoreSelect((s) => s.loot)
	const collected = useStoreSelect((s) => s.collected)
	const greyCollected = useStoreSelect((s) => s.map.greyCollected)
	// Re-checked each minute, but the markers rebuild only when this layer's looted spots change
	useMinuteTick()
	const lootable = isLootLayer(layer.id) && loot.grey
	const collectible = isCollectibleLayer(layer.id) && greyCollected
	// Dungeons are cleared, not looted
	const done = CLICK_ONLY_LOOT.has(layer.id) ? 'cleared' : 'looted'
	// Only lootable layers depend on timers; others never rebuild for them
	const timers = lootable ? `${coolingKeys(layer.id, loot)}|${loot.minutes[layer.id]}` : ''
	// Collectible layers rebuild only when their own collected markers change
	const got = collectible ? collectedKeys(layer.id, collected) : ''
	useEffect(() => {
		const image = layer.icon ? iconImage(layer.icon) : undefined
		const group = L.layerGroup()
		for (const p of layerPoints(layer, map)) {
			const readyAt = lootable ? lootReadyAt(p.key, loot) : null
			const isCollected = collectible && collected[p.key] != null
			if ((readyAt || isCollected) && hideLooted) continue
			const marker = image
				? new IconMarker(toLatLng(p.px, p.py), { radius: 9, stroke: false, fill: false, image, dim: !!readyAt || isCollected })
				: L.circleMarker(toLatLng(p.px, p.py), { radius: 5, color: theme.palette.primary.main, weight: 2, fillOpacity: readyAt || isCollected ? 0.15 : 0.6 })
			const name = p.label ? `${p.label} (${layer.name})` : layer.name
			// Built when shown, so the countdown is current
			marker.bindTooltip(
				() => {
					if (isCollected) return `${name}<br>Collected`
					if (!lootable) return name
					const ready = lootReadyAt(p.key, loot)
					const hint = onLootClick ? (ready ? '<br><i>Click to mark it ready</i>' : `<br><i>Click to mark it ${done}</i>`) : ''
					return `${name}${ready ? `<br>${done === 'cleared' ? 'Cleared' : 'Looted'}, ${describeReady(ready)}` : ''}${hint}`
				},
				{ direction: 'top', offset: [0, -8] }
			)
			if (isLootLayer(layer.id) && onLootClick) marker.on('click', () => onLootClick(p.key, !!readyAt))
			group.addLayer(marker)
		}
		group.addTo(leaflet)
		return () => {
			group.remove()
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [leaflet, layer, map, hideLooted, onLootClick, timers, got])
	return null
}

/** This layer's collected effigies or journals */
function collectedKeys(layerId: string, collected: Record<string, number>): string {
	const prefix = `${layerId}:`
	return Object.keys(collected)
		.filter((k) => k.startsWith(prefix))
		.sort()
		.join(',')
}

/** This layer's spots that are looted and not back yet */
function coolingKeys(layerId: string, loot: LootState): string {
	const prefix = `${layerId}:`
	return Object.keys(loot.looted)
		.filter((k) => k.startsWith(prefix) && lootReadyAt(k, loot) != null)
		.sort()
		.join(',')
}

/** Habitat points are thinned to a grid this many map units wide */
const HABITAT_CELL = 24 / UNIT

/** Circles about one habitat cell across, so they grow with zoom but never shrink out of sight */
const habitatRadius = (zoom: number, alpha: boolean) => Math.max(alpha ? 7 : 4, HABITAT_CELL * 0.6 * 2 ** zoom) + (alpha ? 3 : 0)

/** Where one pal lives: day, night and alpha spots from the game's Paldeck habitat data */
function PalHabitat({ palId, map }: { palId: string; map: MapIndex }) {
	const leaflet = useMap()
	useEffect(() => {
		const flat = palHabitat[palId] ?? []
		const group = L.layerGroup()
		const circles: { marker: L.CircleMarker; alpha: boolean }[] = []
		for (let i = 0; i < flat.length; i += 4) {
			if (flat[i] !== map) continue
			const f = flat[i + 3]
			const alpha = !!(f & HABITAT.ALPHA)
			const color = alpha
				? HABITAT_COLORS.alpha
				: (f & 3) === 3
					? HABITAT_COLORS.both
					: f & HABITAT.NIGHT
						? HABITAT_COLORS.night
						: HABITAT_COLORS.day
			const marker = L.circleMarker(toLatLng(flat[i + 1], flat[i + 2]), {
				radius: habitatRadius(leaflet.getZoom(), alpha),
				color,
				weight: alpha ? 2.5 : 1,
				fillColor: color,
				fillOpacity: alpha ? 0.15 : 0.45
			}).addTo(group)
			circles.push({ marker, alpha })
		}
		const resize = () => {
			const zoom = leaflet.getZoom()
			for (const c of circles) c.marker.setRadius(habitatRadius(zoom, c.alpha))
		}
		group.addTo(leaflet)
		leaflet.on('zoomend', resize)
		return () => {
			leaflet.off('zoomend', resize)
			group.remove()
		}
	}, [leaflet, palId, map])
	return null
}

/** Shades areas by how many pals you still need to catch live there */
function UncaughtShading({ map, palIds }: { map: MapIndex; palIds: string[] }) {
	const leaflet = useMap()
	useEffect(() => {
		const CELL = 256
		const cells = new Map<string, { px: number; py: number; pals: Set<string> }>()
		for (const palId of palIds) {
			const flat = palHabitat[palId] ?? []
			for (let i = 0; i < flat.length; i += 4) {
				if (flat[i] !== map) continue
				const cx = Math.floor(flat[i + 1] / CELL)
				const cy = Math.floor(flat[i + 2] / CELL)
				const key = `${cx}:${cy}`
				let cell = cells.get(key)
				if (!cell) cells.set(key, (cell = { px: (cx + 0.5) * CELL, py: (cy + 0.5) * CELL, pals: new Set() }))
				cell.pals.add(palId)
			}
		}
		const max = Math.max(1, ...[...cells.values()].map((c) => c.pals.size))
		const group = L.layerGroup()
		for (const cell of cells.values()) {
			// Squared so busy areas stand out instead of the whole map shading evenly
			const share = (cell.pals.size / max) ** 2
			const names = [...cell.pals].map((id) => getPal(id).name).sort()
			L.circle(toLatLng(cell.px, cell.py), {
				radius: (CELL / UNIT) * 0.6,
				stroke: false,
				fillColor: share > 0.66 ? '#f07a7a' : share > 0.33 ? '#f0a85c' : '#f0d45c',
				fillOpacity: 0.06 + share * 0.5
			})
				.bindTooltip(
					`<b>${names.length} to catch</b><br>${names.slice(0, 10).join(', ')}${names.length > 10 ? `, +${names.length - 10} more` : ''}`,
					{ sticky: true }
				)
				.addTo(group)
		}
		group.addTo(leaflet)
		return () => {
			group.remove()
		}
	}, [leaflet, map, palIds])
	return null
}

/** Moves the view to a pal's habitat whenever the focus changes */
function FitToPal({ palId, map, nonce }: { palId: string | null; map: MapIndex; nonce: number }) {
	const leaflet = useMap()
	useEffect(() => {
		if (!palId) return
		const flat = palHabitat[palId] ?? []
		const points: L.LatLngTuple[] = []
		for (let i = 0; i < flat.length; i += 4) if (flat[i] === map) points.push(toLatLng(flat[i + 1], flat[i + 2]))
		if (points.length) leaflet.flyToBounds(L.latLngBounds(points).pad(0.3), { maxZoom: 3, duration: 0.6 })
	}, [leaflet, palId, map, nonce])
	return null
}

const PLAYER_ICON = L.divIcon({
	className: '',
	iconSize: [34, 34],
	iconAnchor: [17, 17],
	html: `<div class="pb-player" style="width:34px;height:34px;filter:drop-shadow(0 0 4px rgba(0,0,0,0.8))">
		<svg viewBox="0 0 34 34" width="34" height="34">
			<circle cx="17" cy="17" r="15" fill="rgba(92,200,240,0.18)" stroke="rgba(92,200,240,0.6)" stroke-width="1.5"/>
			<path d="M17 4 L26 27 L17 22 L8 27 Z" fill="#5cc8f0" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round"/>
		</svg>
	</div>`
})

/** You, live from the game; the arrow turns with your camera */
export function PlayerMarker({ map, follow }: { map: MapIndex; follow: boolean }) {
	const leaflet = useMap()
	const { motion, connected } = useBridge()
	const marker = useRef<L.Marker | null>(null)
	// Read inside the frame loop, which is set up once
	const state = useRef({ map, follow, connected })
	state.current = { map, follow, connected }

	useEffect(() => {
		let frame = 0
		const tick = () => {
			frame = requestAnimationFrame(tick)
			const { map, follow, connected } = state.current
			// A hidden map (Map tab not shown) has no size; nothing to draw
			if (!leaflet.getSize().x) return
			const pose = connected ? motion.at() : null
			const here = pose ? worldToPixel(pose.x, pose.y) : null
			if (!pose || !here || here.map !== map) {
				marker.current?.remove()
				marker.current = null
				return
			}
			const latLng = toLatLng(here.px, here.py)
			if (!marker.current) {
				marker.current = L.marker(latLng, { icon: PLAYER_ICON, interactive: false, zIndexOffset: 1000, keyboard: false }).addTo(leaflet)
			} else marker.current.setLatLng(latLng)
			const arrow = marker.current.getElement()?.querySelector<HTMLElement>('.pb-player')
			// Unreal yaw 0 faces +X, which is up on the map; it grows clockwise
			if (arrow) arrow.style.transform = `rotate(${pose.yaw}deg)`
			// A hidden map has no size; panning it then would corrupt the view
			if (follow && leaflet.getSize().x > 0) leaflet.panTo(latLng, { animate: false })
		}
		frame = requestAnimationFrame(tick)
		return () => {
			cancelAnimationFrame(frame)
			marker.current?.remove()
			marker.current = null
		}
	}, [leaflet, motion])
	return null
}

const WILD_BADGE = 'position:absolute;width:16px;height:16px;border-radius:50%;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 3px rgba(0,0,0,0.8)'
const CROWN = '<svg viewBox="0 0 24 24" width="11" height="11"><path fill="#fff" d="M3 18h18l-1.5-10-4.5 4-3-6-3 6-4.5-4z"/></svg>'
const STAR = '<svg viewBox="0 0 24 24" width="11" height="11"><path fill="#0e1014" d="M12 2l2.9 6.9 7.1.6-5.4 4.7 1.7 7.1L12 17.6 5.7 21.3l1.7-7.1L2 9.5l7.1-.6z"/></svg>'

/**
 * A portrait for one or more wild pals of a species, with a count and alpha / lucky badges. The ring
 * follows the game's colors: red for alphas, blue for lucky pals, yellow once you've caught
 * CATCH_TARGET of the species, white before that.
 */
function wildIcon(g: WildGroup, size: number, caught: boolean): L.DivIcon {
	const ring = g.alpha ? HABITAT_COLORS.alpha : g.lucky ? HABITAT_COLORS.both : caught ? HABITAT_COLORS.day : 'rgba(232,236,242,0.9)'
	const badges = [
		g.alpha && `<span style="${WILD_BADGE};left:-4px;top:-4px;background:${HABITAT_COLORS.alpha}">${CROWN}</span>`,
		g.lucky && `<span style="${WILD_BADGE};right:-4px;top:-4px;background:${HABITAT_COLORS.both}">${STAR}</span>`,
		g.count > 1 &&
			`<span style="position:absolute;right:-5px;bottom:-5px;min-width:17px;height:17px;padding:0 4px;box-sizing:border-box;border-radius:9px;background:#0e1014;border:1.5px solid #e8ecf2;color:#e8ecf2;font:700 11px/14px Roboto,system-ui,sans-serif;text-align:center">${g.count}</span>`
	]
	return L.divIcon({
		className: '',
		iconSize: [size, size],
		iconAnchor: [size / 2, size / 2],
		html: `<div style="position:relative;width:${size}px;height:${size}px">
			<img src="${asset(`pals/${g.palId}.png`)}" alt="" style="width:100%;height:100%;box-sizing:border-box;border-radius:50%;border:2px solid ${ring};background:#1b1e26;box-shadow:0 1px 4px rgba(0,0,0,0.8)">
			${badges.filter(Boolean).join('')}
		</div>`
	})
}

function wildTooltip(g: WildGroup): string {
	const name = getPal(g.palId).name
	const levels = g.maxLevel > g.minLevel ? `Lv ${g.minLevel}-${g.maxLevel}` : g.minLevel ? `Lv ${g.minLevel}` : ''
	const kind = [g.alpha && 'Alpha', g.lucky && 'Lucky'].filter(Boolean).join(', ')
	return [`<b>${g.count > 1 ? `${g.count} ` : ''}${name}</b>`, levels, kind].filter(Boolean).join('<br>')
}

/**
 * Wild pals the game has loaded around you. Pals of one species close together on screen share a
 * portrait with a count; alphas and lucky pals always get their own.
 */
export function WildPalMarkers({ map, size, interactive = false, visible = true }: { map: MapIndex; size: number; interactive?: boolean; visible?: boolean }) {
	const leaflet = useMap()
	const wild = useWildPals()
	const catches = useStoreSelect((s) => s.catches)
	const [zoom, setZoom] = useState(() => leaflet.getZoom())
	useEffect(() => {
		const onZoom = () => setZoom(leaflet.getZoom())
		leaflet.on('zoomend', onZoom)
		return () => {
			leaflet.off('zoomend', onZoom)
		}
	}, [leaflet])
	useEffect(() => {
		// A hidden Map tab skips the work; showing it again rebuilds
		if (!visible) return
		// Portraits closer than about one portrait apart on screen merge; one image pixel is 2^zoom / UNIT screen pixels
		const groups = groupWildPals(wild, map, (size * 0.9 * UNIT) / 2 ** zoom)
		const layer = L.layerGroup()
		for (const g of groups) {
			const caught = (catches[g.palId] ?? 0) >= CATCH_TARGET
			const marker = L.marker(toLatLng(g.px, g.py), { icon: wildIcon(g, size, caught), interactive, keyboard: false, zIndexOffset: g.alpha || g.lucky ? 600 : 500 })
			if (interactive) marker.bindTooltip(wildTooltip(g), { direction: 'top', offset: [0, -size / 2] })
			layer.addLayer(marker)
		}
		layer.addTo(leaflet)
		return () => {
			layer.remove()
		}
	}, [leaflet, wild, map, zoom, size, interactive, visible, catches])
	return null
}

/** Leaflet measures its container once; re-measure whenever the Map tab is shown again */
function ResizeWhenShown({ visible }: { visible: boolean }) {
	const leaflet = useMap()
	useEffect(() => {
		if (visible) leaflet.invalidateSize({ pan: false })
	}, [leaflet, visible])
	return null
}

function CoordinateReadout({ map }: { map: MapIndex }) {
	const [pos, setPos] = useState<[number, number] | null>(null)
	useMapEvents({
		mousemove: (e) => setPos(pixelToIngame(map, e.latlng.lng * UNIT, -e.latlng.lat * UNIT)),
		mouseout: () => setPos(null)
	})
	if (!pos) return null
	return (
		<Box
			sx={{
				position: 'absolute',
				left: 12,
				bottom: 12,
				zIndex: 1000,
				px: 1,
				py: 0.25,
				borderRadius: 1,
				bgcolor: 'rgba(20,22,28,0.85)',
				fontVariantNumeric: 'tabular-nums',
				pointerEvents: 'none'
			}}
		>
			<Typography variant="caption" fontWeight={600}>
				{Math.round(pos[0])}, {Math.round(pos[1])}
			</Typography>
		</Box>
	)
}

function SettingRow({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (on: boolean) => void; hint?: string }) {
	return (
		<Box sx={{ display: 'flex', alignItems: 'center', py: 0.25 }}>
			<Typography variant="body2" sx={{ flex: 1 }} title={hint}>
				{label}
			</Typography>
			<Switch size="small" checked={checked} onChange={(e) => onChange(e.target.checked)} />
		</Box>
	)
}

/** The Map tab's settings: what to shade and show, effigy and journal syncing, loot timers */
function MapSettings({ open, onClose, uncaughtCount }: { open: boolean; onClose: () => void; uncaughtCount: number }) {
	const prefs = useStoreSelect((s) => s.map)
	const loot = useStoreSelect((s) => s.loot)
	const collectedCount = useStoreSelect((s) => Object.keys(s.collected).length)
	const { updateMap, updateLoot, clearCollected } = useActions()
	const { connected } = useBridge()
	useMinuteTick()
	const cooling = Object.keys(loot.looted).filter((k) => lootReadyAt(k, loot) != null).length
	return (
		<Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
			<DialogTitle>Map Settings</DialogTitle>
			<DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
				<Box>
					<Typography variant="overline" color="text.secondary">
						Pals
					</Typography>
					<SettingRow label="Shade Where Uncaught Pals Live" checked={prefs.uncaught} onChange={(uncaught) => updateMap({ uncaught })} hint={`${uncaughtCount} pals still need ${CATCH_TARGET} catches`} />
					<SettingRow label="Show Nearby Wild Pals" checked={prefs.wild} onChange={(wild) => updateMap({ wild })} />
					{prefs.wild && connected && <WildCount />}
				</Box>
				<Box>
					<Typography variant="overline" color="text.secondary">
						Effigies and Journals
					</Typography>
					<SettingRow label="Sync Collected From the Game" checked={prefs.syncCollected} onChange={(syncCollected) => updateMap({ syncCollected })} hint="Needs the game link" />
					<SettingRow label="Grey Out Collected" checked={prefs.greyCollected} onChange={(greyCollected) => updateMap({ greyCollected })} hint="Collected ones also leave the minimap and compass" />
					<Box sx={{ display: 'flex', alignItems: 'center', mt: 0.5 }}>
						<Typography variant="caption" color="text.secondary" sx={{ flex: 1 }}>
							{collectedCount} collected
						</Typography>
						{collectedCount > 0 && (
							<Button size="small" onClick={clearCollected}>
								Clear Collected
							</Button>
						)}
					</Box>
				</Box>
				<Box>
					<Typography variant="overline" color="text.secondary">
						Loot
					</Typography>
					<SettingRow label="Mark Looted When I Stand on It" checked={loot.auto} onChange={(auto) => updateLoot({ auto })} hint="Needs the game link. Dungeons are marked by clicking only." />
					<SettingRow label="Grey Out Looted" checked={loot.grey} onChange={(grey) => updateLoot({ grey })} hint="Looted spots also leave the minimap and compass until they're back" />
					{Object.keys(LOOT_DEFAULT_MINUTES).map((id) => (
						<Box key={id} sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.25 }}>
							<Typography variant="body2" sx={{ flex: 1 }}>
								{mapLayers.find((l) => l.id === id)?.name ?? id}
							</Typography>
							<TextField
								size="small"
								type="number"
								value={loot.minutes[id]}
								onChange={(e) => updateLoot({ minutes: { ...loot.minutes, [id]: Math.max(1, Number(e.target.value) || 1) } })}
								slotProps={{ input: { endAdornment: <InputAdornment position="end">min</InputAdornment> } }}
								sx={{ width: 110, '& input': { py: 0.5 } }}
							/>
						</Box>
					))}
					<Box sx={{ display: 'flex', alignItems: 'center', mt: 0.5 }}>
						<Typography variant="caption" color="text.secondary" sx={{ flex: 1 }}>
							{cooling} looted
						</Typography>
						{cooling > 0 && (
							<Button size="small" onClick={() => updateLoot({ looted: {} })}>
								Clear All Timers
							</Button>
						)}
					</Box>
				</Box>
			</DialogContent>
			<DialogActions>
				<Button onClick={onClose}>Done</Button>
			</DialogActions>
		</Dialog>
	)
}

const LayerList = memo(function LayerList({ map }: { map: MapIndex }) {
	const prefs = useStoreSelect((s) => s.map)
	const { updateMap } = useActions()
	const [search, setSearch] = useState('')
	const [open, setOpen] = useState<Set<string>>(new Set(['Collectibles', 'Resource']))
	const on = new Set(prefs.layers)

	const groups = useMemo(() => {
		const q = search.trim().toLowerCase()
		const counted = mapLayers
			.map((l) => ({ layer: l, count: layerPoints(l, map).length }))
			.filter((l) => l.count > 0 && (!q || l.layer.name.toLowerCase().includes(q)))
		return CATEGORY_ORDER.map((cat) => ({ cat, items: counted.filter((l) => l.layer.category === cat).sort((a, b) => a.layer.name.localeCompare(b.layer.name)) })).filter(
			(g) => g.items.length
		)
	}, [map, search])

	const toggle = (id: string) => {
		const next = new Set(on)
		if (next.has(id)) next.delete(id)
		else next.add(id)
		updateMap({ layers: [...next] })
	}
	/** Every marker type in a category on, or all of them off when they already are */
	const toggleAll = (ids: string[]) => {
		const next = new Set(on)
		const allOn = ids.every((id) => next.has(id))
		for (const id of ids) {
			if (allOn) next.delete(id)
			else next.add(id)
		}
		updateMap({ layers: [...next] })
	}

	return (
		<Box>
			<Box sx={{ display: 'flex', gap: 1, alignItems: 'center', mb: 1 }}>
				<TextField
					size="small"
					fullWidth
					placeholder="Find a marker type"
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					slotProps={{
						input: {
							startAdornment: (
								<InputAdornment position="start">
									<SearchIcon fontSize="small" />
								</InputAdornment>
							)
						}
					}}
				/>
				{on.size > 0 && (
					<Button size="small" onClick={() => updateMap({ layers: [] })} sx={{ whiteSpace: 'nowrap' }}>
						Hide All
					</Button>
				)}
			</Box>
			{groups.map(({ cat, items }) => {
				const expanded = open.has(cat) || !!search
				const shown = items.filter((i) => on.has(i.layer.id)).length
				return (
					<Box key={cat} sx={{ mb: 0.5 }}>
						<Box
							onClick={() => setOpen((s) => (s.has(cat) ? new Set([...s].filter((c) => c !== cat)) : new Set([...s, cat])))}
							sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5, cursor: 'pointer', userSelect: 'none' }}
						>
							<ExpandMoreIcon fontSize="small" sx={{ transform: expanded ? 'none' : 'rotate(-90deg)', transition: 'transform 150ms', color: 'text.secondary' }} />
							<Checkbox
								size="small"
								disableRipple
								checked={shown === items.length}
								indeterminate={shown > 0 && shown < items.length}
								onClick={(e) => e.stopPropagation()}
								onChange={() => toggleAll(items.map((i) => i.layer.id))}
								sx={{ p: 0.25, ml: -0.5 }}
							/>
							<Typography variant="subtitle2" sx={{ flex: 1 }}>
								{CATEGORY_NAMES[cat] ?? cat}
							</Typography>
							{shown > 0 && <Chip size="small" label={shown} color="primary" sx={{ height: 18, fontSize: 11 }} />}
						</Box>
						<Collapse in={expanded}>
							{items.map(({ layer, count }) => (
								<Box
									key={layer.id}
									onClick={() => toggle(layer.id)}
									sx={{
										display: 'flex',
										alignItems: 'center',
										gap: 1,
										pl: 3,
										pr: 0.5,
										py: 0.25,
										borderRadius: 1,
										cursor: 'pointer',
										'&:hover': { bgcolor: 'action.hover' }
									}}
								>
									<Checkbox size="small" checked={on.has(layer.id)} disableRipple sx={{ p: 0.25 }} />
									{layer.icon ? (
										<img src={asset(`map/icons/${layer.icon}`)} alt="" width={20} height={20} />
									) : (
										<Box sx={{ width: 20 }} />
									)}
									<Typography variant="body2" sx={{ flex: 1 }} noWrap title={layer.random ? 'Appears at one of these spots at a time' : undefined}>
										{layer.name}
									</Typography>
									<Typography variant="caption" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
										{count}
									</Typography>
								</Box>
							))}
						</Collapse>
					</Box>
				)
			})}
		</Box>
	)
})

/** How many wild pals are loaded; its own component, so the wild pal updates don't redraw the page */
function WildCount() {
	const count = useWildPals().length
	return (
		<Typography variant="caption" color="text.secondary">
			{count ? `${count} wild pals loaded around you.` : 'No wild pals loaded around you.'}
		</Typography>
	)
}

export function MapPage({ focus, visible }: { focus: { palId: string; nonce: number } | null; visible: boolean }) {
	const catches = useStoreSelect((s) => s.catches)
	const prefs = useStoreSelect((s) => s.map)
	const disabledRegions = useStoreSelect((s) => s.settings.disabledRegions)
	const { setLooted } = useActions()
	const [map, setMap] = useState<MapIndex>(0)
	const [palId, setPalId] = useState<string | null>(null)
	const [fitNonce, setFitNonce] = useState(0)
	const [follow, setFollow] = useState(false)
	const [settingsOpen, setSettingsOpen] = useState(false)
	const { connected } = useBridge()
	const liveMap = useLiveValue((live) => (live ? worldToPixel(live.x, live.y).map : null))
	const playerMap = connected ? liveMap : null

	// While following, show whichever map you're on
	useEffect(() => {
		if (follow && playerMap != null && playerMap !== map) setMap(playerMap)
	}, [follow, playerMap, map])
	const lastFocus = useRef<number | null>(null)

	// A pal opened from the Paldeck: show its habitat on whichever map holds most of it
	useEffect(() => {
		if (!focus || focus.nonce === lastFocus.current) return
		lastFocus.current = focus.nonce
		const flat = palHabitat[focus.palId] ?? []
		let onTree = 0
		for (let i = 0; i < flat.length; i += 4) if (flat[i] === 1) onTree++
		setMap(onTree > flat.length / 8 ? 1 : 0)
		setPalId(focus.palId)
		setFitNonce((n) => n + 1)
	}, [focus])

	const uncaught = useMemo(
		() => pals.filter((p) => (catches[p.id] ?? 0) < CATCH_TARGET && palHabitat[p.id]?.length).map((p) => p.id),
		[catches]
	)

	// Regions ranked by how many still-needed pals spawn there (skipping regions turned off in Map access)
	const regionRanking = useMemo(() => {
		const counts = new Map<string, number>()
		for (const id of uncaught) for (const r of spawnRegions(id)) if (r !== 'other' && !disabledRegions.includes(r)) counts.set(r, (counts.get(r) ?? 0) + 1)
		return REGIONS.filter((r) => counts.get(r.key)).sort((a, b) => counts.get(b.key)! - counts.get(a.key)!).slice(0, 6).map((r) => ({ key: r.key, count: counts.get(r.key)! }))
	}, [uncaught, disabledRegions])

	const shownLayers = useMemo(() => mapLayers.filter((l) => prefs.layers.includes(l.id)), [prefs.layers])
	const onLootClick = useCallback((key: string, looted: boolean) => setLooted(key, looted ? null : Date.now()), [setLooted])
	const tileUrl = asset(`map/${map === 0 ? 'main' : 'worldTree'}/z{z}x{x}y{y}.webp`)

	return (
		<Paper variant="outlined" sx={{ height: '100%', minHeight: 0, display: 'grid', gridTemplateColumns: '300px 1fr', overflow: 'hidden' }}>
			<Box sx={{ borderRight: 1, borderColor: 'divider', overflowY: 'auto', p: 1.5, display: 'flex', flexDirection: 'column', gap: 2 }}>
				<Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
					<ToggleButtonGroup size="small" exclusive fullWidth value={map} onChange={(_, v: MapIndex | null) => v != null && setMap(v)}>
						<ToggleButton value={0}>Palpagos</ToggleButton>
						<ToggleButton value={1}>World Tree</ToggleButton>
					</ToggleButtonGroup>
					<Tooltip title="Map Settings">
						<IconButton onClick={() => setSettingsOpen(true)}>
							<SettingsIcon />
						</IconButton>
					</Tooltip>
				</Box>

				<Box>
					<Typography variant="overline" color="text.secondary">
						Pals
					</Typography>
					<Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
						<Box sx={{ flex: 1 }}>
							<PalPicker
								value={palId}
								label="Show Where a Pal Lives"
								onChange={(id) => {
									setPalId(id)
									setFitNonce((n) => n + 1)
								}}
							/>
						</Box>
						{palId && (
							<IconButton size="small" title="Clear" onClick={() => setPalId(null)}>
								<CloseIcon fontSize="small" />
							</IconButton>
						)}
					</Box>
					{palId && (
						<Box sx={{ display: 'flex', gap: 1.5, mt: 1, flexWrap: 'wrap' }}>
							{(
								[
									['Day', HABITAT_COLORS.day],
									['Night', HABITAT_COLORS.night],
									['Day and night', HABITAT_COLORS.both],
									['Alpha', HABITAT_COLORS.alpha]
								] as const
							).map(([label, color]) => (
								<Box key={label} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
									<Box sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: color }} />
									<Typography variant="caption">{label}</Typography>
								</Box>
							))}
						</Box>
					)}
					{prefs.uncaught && regionRanking.length > 0 && (
						<Box sx={{ mt: 1.5 }}>
							<Typography variant="caption" color="text.secondary">
								Most Uncaught Pals by Region
							</Typography>
							{regionRanking.map((r) => (
								<Box key={r.key} sx={{ display: 'flex', justifyContent: 'space-between', py: 0.25 }}>
									<Typography variant="body2">{regionName(r.key)}</Typography>
									<Typography variant="body2" fontWeight={700} sx={{ fontVariantNumeric: 'tabular-nums' }}>
										{r.count}
									</Typography>
								</Box>
							))}
						</Box>
					)}
				</Box>

				<Box>
					<Typography variant="overline" color="text.secondary">
						Markers
					</Typography>
					<LayerList map={map} />
				</Box>
			</Box>
			<MapSettings open={settingsOpen} onClose={() => setSettingsOpen(false)} uncaughtCount={uncaught.length} />

			<Box sx={{ position: 'relative', minHeight: 0, bgcolor: '#0e1014', '& .leaflet-container': { background: '#0e1014', fontFamily: 'inherit' } }}>
				<MapContainer
					key={map}
					crs={L.CRS.Simple}
					bounds={BOUNDS}
					maxBounds={[
						[-640, -128],
						[128, 640]
					]}
					minZoom={0}
					maxZoom={6}
					zoomSnap={0.25}
					attributionControl={false}
					// Markers draw on the map's canvas; IconMarker relies on it
					preferCanvas
					style={{ height: '100%', width: '100%' }}
				>
					<TileLayer url={tileUrl} tileSize={512} minNativeZoom={0} maxNativeZoom={4} noWrap bounds={BOUNDS} />
					{shownLayers.map((l) => (
						<LayerMarkers key={l.id} layer={l} map={map} onLootClick={onLootClick} />
					))}
					{prefs.uncaught && <UncaughtShading map={map} palIds={uncaught} />}
					{palId && <PalHabitat palId={palId} map={map} />}
					{prefs.wild && <WildPalMarkers map={map} size={30} interactive visible={visible} />}
					<FitToPal palId={palId} map={map} nonce={fitNonce} />
					<CoordinateReadout map={map} />
					<PlayerMarker map={map} follow={follow} />
					<ResizeWhenShown visible={visible} />
				</MapContainer>
				{connected && (
					<Button
						size="small"
						variant={follow ? 'contained' : 'outlined'}
						startIcon={<MyLocationIcon />}
						onClick={() => setFollow((f) => !f)}
						sx={{ position: 'absolute', top: 12, right: 12, zIndex: 1000, bgcolor: follow ? undefined : 'rgba(20,22,28,0.85)' }}
					>
						{follow ? 'Following You' : 'Follow Me'}
					</Button>
				)}
				{palId && (
					<Box
						sx={{
							position: 'absolute',
							top: 12,
							left: 56,
							zIndex: 1000,
							display: 'flex',
							alignItems: 'center',
							gap: 1,
							px: 1.25,
							py: 0.75,
							borderRadius: 2,
							bgcolor: 'rgba(20,22,28,0.9)',
							border: 1,
							borderColor: 'divider'
						}}
					>
						<PalAvatar palId={palId} size={28} />
						<Box>
							<Typography variant="body2" fontWeight={700}>
								{getPal(palId).name}
							</Typography>
							<Typography variant="caption" color="text.secondary">
								{palHabitat[palId]?.length ? spawnRegions(palId).map(regionName).join(', ') : 'No wild habitat'}
							</Typography>
						</Box>
						<Tooltip title={`${catches[palId] ?? 0} of ${CATCH_TARGET} caught`}>
							<Chip
								size="small"
								label={`${Math.min(catches[palId] ?? 0, CATCH_TARGET)}/${CATCH_TARGET}`}
								color={(catches[palId] ?? 0) >= CATCH_TARGET ? 'success' : 'default'}
								variant="outlined"
							/>
						</Tooltip>
					</Box>
				)}
			</Box>
		</Paper>
	)
}
