import type { LngLat } from '../model/schema';
import { t } from '../../i18n';
import { formatBearing, formatMils } from './geo';
import { bearingIn, type NorthRef } from './north';

/** A true bearing as shown to people: in the chosen unit, against the chosen north, which it names ("045° GeN"). */
export function bearingLabel(trueDeg: number, at: LngLat, unit: 'deg' | 'mil', ref: NorthRef, date: Date = new Date()): string {
    const deg = bearingIn(trueDeg, ref, at, date);
    return `${unit === 'mil' ? formatMils(deg) : formatBearing(deg)} ${t(`north.short.${ref}`)}`;
}
