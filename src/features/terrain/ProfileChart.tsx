import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatDistance } from '../../core/geo/geo';
import type { Profile } from '../../core/terrain/profile';
import type { Sight } from '../../core/terrain/sight';
import { useTerrain } from '../../core/terrain/store';
import { useT } from '../../i18n';

const H = 132;
const PAD = { top: 12, right: 8, bottom: 20, left: 34 };

/** Two or three round heights for the axis. */
function heightTicks(min: number, max: number): number[] {
    const span = max - min;
    const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find((s) => span / s <= 3) ?? 1000;
    const ticks: number[] = [];
    for (let v = Math.ceil(min / step) * step; v <= max + 1e-6; v += step) {
        ticks.push(v);
    }
    return ticks;
}

/** Ground along a line. Pointing at it (or the arrow keys) marks the spot on the map. */
export function ProfileChart({ profile, sight }: { profile: Profile; sight: Sight | null }) {
    const t = useT();
    const box = useRef<HTMLDivElement>(null);
    const clip = useId();
    const [width, setWidth] = useState(320);
    const [index, setIndex] = useState<number | null>(null);
    useEffect(() => {
        const element = box.current;
        if (!element) {
            return;
        }
        const observer = new ResizeObserver(() => setWidth(Math.max(200, element.clientWidth)));
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    const { points, length } = profile;
    useEffect(() => {
        setIndex(null);
    }, [profile]);
    useEffect(() => {
        useTerrain.setState({ cursor: index === null ? null : points[index]?.p ?? null });
    }, [index, points]);
    useEffect(() => () => useTerrain.setState({ cursor: null }), []);

    const scale = useMemo(() => {
        // A flat line must look flat: never less than 4 m from bottom to top.
        const high = Math.max(profile.max, sight ? Math.max(sight.from, sight.to) : -Infinity);
        const middle = (profile.min + high) / 2;
        const half = Math.max(2, ((high - profile.min) / 2) * 1.08);
        const lo = middle - half;
        const hi = middle + half;
        const x = (d: number) => PAD.left + (d / length) * (width - PAD.left - PAD.right);
        const y = (h: number) => PAD.top + ((hi - h) / (hi - lo)) * (H - PAD.top - PAD.bottom);
        return { lo, hi, x, y };
    }, [profile, sight, width, length]);
    const { lo, hi, x, y } = scale;

    const { line, area } = useMemo(() => {
        let path = '';
        let fill = '';
        let from: number | null = null;
        let previous = 0;
        const base = H - PAD.bottom;
        for (const point of points) {
            if (point.h === null) {
                if (from !== null) {
                    fill += `L${x(previous).toFixed(1)} ${base}L${x(from).toFixed(1)} ${base}Z`;
                }
                from = null;
                continue;
            }
            const command = `${from === null ? 'M' : 'L'}${x(point.d).toFixed(1)} ${y(point.h).toFixed(1)}`;
            path += command;
            fill += command;
            from ??= point.d;
            previous = point.d;
        }
        if (from !== null) {
            fill += `L${x(previous).toFixed(1)} ${base}L${x(from).toFixed(1)} ${base}Z`;
        }
        return { line: path, area: fill };
    }, [points, x, y]);

    const at = (clientX: number) => {
        const rect = box.current?.getBoundingClientRect();
        if (!rect) {
            return;
        }
        const d = ((clientX - rect.left - PAD.left) / (width - PAD.left - PAD.right)) * length;
        let best = 0;
        points.forEach((point, i) => {
            if (Math.abs(point.d - d) < Math.abs(points[best].d - d)) {
                best = i;
            }
        });
        setIndex(best);
    };
    const spot = index === null ? null : points[index];
    const spotText = spot ? t('terrain.spot', { d: formatDistance(spot.d), h: spot.h === null ? '–' : spot.h.toFixed(1) }) : null;
    const steep = profile.steepest && Math.abs(profile.steepest.grade) >= 0.02 ? profile.steepest : null;

    return (
        <div
            ref={box}
            className="profile"
            role="slider"
            tabIndex={0}
            aria-label={t('terrain.chart', { length: formatDistance(length), min: profile.min.toFixed(1), max: profile.max.toFixed(1) })}
            aria-valuemin={0}
            aria-valuemax={Math.round(length)}
            aria-valuenow={Math.round(spot?.d ?? 0)}
            aria-valuetext={spotText ?? undefined}
            data-testid="profile"
            onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                at(event.clientX);
            }}
            onPointerMove={(event) => {
                if (event.pointerType === 'mouse' || event.buttons > 0) {
                    at(event.clientX);
                }
            }}
            onPointerLeave={(event) => {
                if (event.pointerType === 'mouse') {
                    setIndex(null);
                }
            }}
            onKeyDown={(event) => {
                const jump = Math.max(1, Math.round(points.length / 40));
                const last = points.length - 1;
                const current = index ?? 0;
                const next = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? current + jump
                    : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? current - jump
                        : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
                if (next !== null) {
                    event.preventDefault();
                    event.stopPropagation();
                    setIndex(Math.max(0, Math.min(last, next)));
                }
            }}
            onBlur={() => setIndex(null)}
        >
            <svg width={width} height={H} aria-hidden>
                <defs>
                    <clipPath id={clip}>
                        {steep ? <rect x={x(steep.from)} y={0} width={Math.max(3, x(steep.to) - x(steep.from))} height={H} /> : <rect width={0} height={0} />}
                    </clipPath>
                </defs>
                {heightTicks(lo, hi).map((h) => (
                    <g key={h}>
                        <line className="profile__grid" x1={PAD.left} x2={width - PAD.right} y1={y(h)} y2={y(h)} />
                        <text className="profile__tick" x={PAD.left - 5} y={y(h) + 3.5} textAnchor="end">{Number.isInteger(h) ? h : h.toFixed(1)}</text>
                    </g>
                ))}
                <path className="profile__area" d={area} />
                <path className="profile__line" d={line} />
                <path className="profile__steep" d={line} clipPath={`url(#${clip})`} />
                {sight ? (
                    <>
                        <line className={`profile__sight ${sight.blocked ? 'is-blocked' : ''}`} x1={x(0)} y1={y(sight.from)} x2={x(length)} y2={y(sight.to)} />
                        <circle className="profile__tight" cx={x(sight.at)} cy={y(sight.from + ((sight.to - sight.from) * sight.at) / sight.distance)} r={4} />
                    </>
                ) : null}
                {spot ? (
                    <>
                        <line className="profile__spot" x1={x(spot.d)} x2={x(spot.d)} y1={PAD.top} y2={H - PAD.bottom} />
                        {spot.h !== null ? <circle className="profile__dot" cx={x(spot.d)} cy={y(spot.h)} r={4.5} /> : null}
                    </>
                ) : null}
                <text className="profile__tick" x={PAD.left} y={H - 5}>0</text>
                <text className="profile__tick" x={width - PAD.right} y={H - 5} textAnchor="end">{formatDistance(length)}</text>
                {spotText ? <text className="profile__value" x={(width + PAD.left) / 2} y={H - 5} textAnchor="middle">{spotText}</text> : null}
            </svg>
        </div>
    );
}
