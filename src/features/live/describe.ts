import { distanceM, formatDistance, formatLngLat } from '../../core/geo/geo';
import { toMgrs } from '../../core/geo/mgrs';
import { clashParts, sameValue, type Path } from '../../core/live/merge';
import type { KeptConflict } from '../../core/live/keep';
import { SYNCED_COLLECTIONS, type LngLat, type Project, type SyncedCollection } from '../../core/model/schema';
import { usePrefs } from '../../core/store/prefs';
import type { StringKey, useT } from '../../i18n';

/** Clashing values in words: what a person who never saw the data model reads in the conflict list. */

type T = ReturnType<typeof useT>;
type Obj = Record<string, unknown>;

const FIELDS: Record<string, StringKey> = {
    pos: 'live.field.pos', start: 'live.field.start', end: 'live.field.end', labelPos: 'live.field.labelPos', center: 'live.field.pos', points: 'live.field.points', shape: 'live.field.shape',
    radiusM: 'live.field.radius', label: 'common.label', notes: 'common.notes', color: 'common.color', opacity: 'common.opacity', fillOpacity: 'common.opacity', visible: 'common.visible', locked: 'common.locked',
    layerId: 'common.layer', teamId: 'common.team', phaseIds: 'live.field.phases', type: 'live.field.type', style: 'live.field.style', category: 'live.field.type', symbol: 'live.field.symbol', objectiveStatus: 'live.field.status',
    text: 'live.field.text', size: 'live.field.size', width: 'live.field.width', name: 'common.name', corners: 'live.field.corners', controlPoints: 'live.field.corners', fit: 'live.field.corners',
    attachments: 'live.field.attachments', camera: 'live.field.camera', areaId: 'live.field.area', event: 'live.field.event', grid: 'live.field.grid', callsign: 'live.field.callsign', radioChannel: 'live.field.radio',
    strength: 'live.field.strength', leader: 'live.field.leader', side: 'live.field.side', role: 'live.field.role', mission: 'live.field.mission', task: 'live.field.task', objective: 'live.field.objective',
    startPoint: 'live.field.startPoint', rallyPoint: 'live.field.rallyPoint', timing: 'live.field.timing', actionsOnContact: 'live.field.contact', contingency: 'live.field.contingency', equipment: 'live.field.equipment',
    logoAsset: 'live.field.logo', rotation: 'live.field.rotation', arrow: 'live.field.arrow', pattern: 'live.field.pattern', unitScale: 'settings.unitScale', legLabels: 'settings.legLabels',
};
/** Phase times are called start and end as well. */
const PHASE_FIELDS: Record<string, StringKey> = { start: 'live.field.from', end: 'live.field.to' };
const CHOICES: Record<string, string> = { type: 'marker', category: 'zone', style: 'route', objectiveStatus: 'objective' };

const isPoint = (value: unknown): value is LngLat => Array.isArray(value) && value.length === 2 && value.every((n) => typeof n === 'number');
const place = (point: LngLat) => (usePrefs.getState().coordFormat === 'latlng' ? formatLngLat(point) : toMgrs(point));

export function fieldName(t: T, conflict: KeptConflict): string {
    const { path } = conflict.clash;
    if (conflict.collection === 'order') {
        return t('live.kind.order');
    }
    return path.length === 0 ? t('live.field.whole') : nameOf(t, conflict.collection, path);
}

function nameOf(t: T, collection: string, path: Path): string {
    // Items of a list are addressed by their id: the list has the name.
    for (const key of [...path].reverse()) {
        const known = (collection === 'phases' ? PHASE_FIELDS[key] : undefined) ?? FIELDS[key];
        if (known) {
            return t(known);
        }
    }
    return t('live.field.other');
}

/** One side of a clash as text. */
export function valueText(t: T, conflict: KeptConflict, side: 'mine' | 'theirs', project: Project | null): string {
    const { clash, collection } = conflict;
    const value = clash[side];
    if (collection === 'order') {
        const known = conflict.entityId as SyncedCollection;
        const items = new Map(project && SYNCED_COLLECTIONS.includes(known) ? (project[known] as { id: string }[]).map((item) => [item.id, item]) : []);
        const names = (Array.isArray(value) ? value : []).map((id) => items.get(id as string)).filter(Boolean).map((item) => nameOfItem(item) ?? t(`live.kind.${known}`));
        return names.length > 6 ? `${names.slice(0, 6).join(', ')} …` : names.join(', ') || t('common.none');
    }
    if (clash.path.length === 0) {
        if (value === null || value === undefined) {
            return t('live.value.deleted');
        }
        const from = (clash.base ?? {}) as Obj;
        const changed = Object.keys({ ...from, ...(value as Obj) }).filter((key) => !sameValue(from[key], (value as Obj)[key]));
        const names = [...new Set(changed.map((key) => nameOf(t, collection, [key])))];
        return clash.base && names.length > 0 ? t('live.value.changed', { fields: names.join(', ') }) : t('live.value.kept');
    }
    return textOf(t, clash.path, value, project);
}

function nameOfItem(item: unknown): string | undefined {
    const { label, name, text } = item as { label?: string; name?: string; text?: string };
    return label || name || text;
}

function textOf(t: T, path: Path, value: unknown, project: Project | null): string {
    const key = path[path.length - 1];
    if (value === undefined || value === null || value === '') {
        return path[0] === 'attachments' && path.length > 1 ? t('live.value.deleted') : t('live.value.empty');
    }
    if (typeof value === 'boolean') {
        return t(value ? 'common.yes' : 'common.no');
    }
    if (isPoint(value)) {
        return place(value);
    }
    if (key === 'layerId' || key === 'teamId') {
        const list: { id: string; name: string }[] = project?.[key === 'layerId' ? 'layers' : 'teams'] ?? [];
        return list.find((item) => item.id === value)?.name ?? t('live.value.gone');
    }
    if (key === 'phaseIds') {
        const names = (value as string[]).map((id) => project?.phases.find((phase) => phase.id === id)?.name).filter(Boolean);
        return names.length > 0 ? names.join(', ') : t('common.all');
    }
    if (typeof value === 'number') {
        return key === 'radiusM' ? formatDistance(value) : /opacity/i.test(key) ? `${Math.round(value * 100)} %` : String(value);
    }
    if (typeof value === 'string') {
        const choice = path.length === 1 && CHOICES[key] ? `${CHOICES[key]}.${value}` : null;
        const translated = choice ? t(choice as StringKey) : null;
        return translated && translated !== choice ? translated : key === 'logoAsset' ? t('live.value.picture') : value;
    }
    if (key === 'points') {
        return t('live.value.points', { n: (value as unknown[]).length });
    }
    if (key === 'shape') {
        const shape = value as { type: string; radiusM?: number; points?: unknown[] };
        return shape.type === 'circle' ? `${t('zone.circle')} · ${formatDistance(shape.radiusM ?? 0)}` : `${t('zone.polygon')} · ${t('live.value.points', { n: shape.points?.length ?? 0 })}`;
    }
    if (key === 'corners') {
        return `${t('live.value.corner')} ${place((value as LngLat[])[0])}`;
    }
    if (key === 'camera') {
        return place((value as { center: LngLat }).center);
    }
    if (key === 'event') {
        return (value as { edition?: string }).edition ?? t('live.value.set');
    }
    return nameOfItem(value) ?? t('live.value.set');
}

/** A line that makes two similar-looking values comparable: how far apart two positions are. */
export function gapText(t: T, conflict: KeptConflict): string | null {
    const point = (value: unknown) => (isPoint(value) ? value : Array.isArray(value) && value.length === 4 && isPoint(value[0]) ? value[0] : null);
    for (const { mine, theirs } of clashParts(conflict.clash)) {
        const a = point(mine);
        const b = point(theirs);
        if (a && b) {
            const apart = distanceM(a, b);
            return apart >= 0.5 ? t('live.value.apart', { d: formatDistance(apart) }) : null;
        }
    }
    return null;
}
