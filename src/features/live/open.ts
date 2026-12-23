import { closeProject, openProject, useRoute } from '../../core/store/route';

/**
 * Leave the open plan and open a loaded one. `false`: the open plan could not be saved and stays
 * open; the loaded one is on this device but not shown, so nothing may be reported as opened.
 */
export async function leaveAndOpen(projectId: string): Promise<boolean> {
    if (useRoute.getState().route.name === 'workspace' && !(await closeProject())) {
        return false;
    }
    return openProject(projectId);
}
