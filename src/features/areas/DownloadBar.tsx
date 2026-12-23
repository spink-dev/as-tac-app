/** Its own file: the chip on the start screen shows it, and the download dialog brings the map engine along. */
export function DownloadBar({ fraction }: { fraction: number | null }) {
    return fraction === null ? (
        <div className="progress progress--indeterminate"><div className="progress__bar" /></div>
    ) : (
        <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}><div className="progress__bar" style={{ transform: `scaleX(${Math.max(0.04, fraction)})` }} /></div>
    );
}
