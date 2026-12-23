import { db } from '../storage/db';
import { onProjectChange, useProject } from '../store/project';

/**
 * Plans received from another phone open for viewing, so the next state can replace them without
 * losing anything. The mark is kept with the relay record; this small module is loaded at the start
 * and knows the marked plans before any of them opens.
 */
const received = new Set<string>();

export function noteReceived(projectId: string, isReceived: boolean): void {
    if (isReceived) {
        received.add(projectId);
    } else {
        received.delete(projectId);
    }
}

function protect(): void {
    const { project, readOnly, setReadOnly } = useProject.getState();
    if (project && !readOnly && received.has(project.id)) {
        setReadOnly('viewer');
    }
}

async function refresh(): Promise<void> {
    const rows = await db.kv.where('key').startsWith('relay:plan:').toArray();
    for (const row of rows) {
        const record = row.value as { projectId?: unknown; role?: unknown };
        if (typeof record?.projectId === 'string') {
            noteReceived(record.projectId, record.role === 'received');
        }
    }
    protect();
}

/** Call once at the start of the app. */
export function installRelayGuard(): () => void {
    const load = () => void refresh().catch((error: unknown) => console.warn('relay: marks could not be read', error));
    load();
    return onProjectChange((_prev, next, source) => {
        if (source === 'load' && next) {
            protect();
            // Another window may have received it since.
            load();
        }
    });
}
