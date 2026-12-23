import { isEnvelope } from './envelope';
import { MAX_PAYLOAD } from './fountain';
import type { Project } from '../model/schema';

/**
 * A signed state as a file, for Quick Share, AirDrop or a messenger: the same bytes as in the codes.
 * `.txt`, because Chrome's share sheet refuses every type it does not know.
 */
export function relayFile(bytes: Uint8Array, project: Pick<Project, 'name'>): { blob: Blob; filename: string } {
    const base = project.name.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 50) || 'plan';
    return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'text/plain' }), filename: `${base}-stand.astac.txt` };
}

export async function isRelayFile(file: Blob): Promise<boolean> {
    return file.size <= MAX_PAYLOAD && isEnvelope(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
}
