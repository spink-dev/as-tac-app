import { describe, expect, it } from 'vitest';
import { deflateSync } from 'fflate';
import { decodePlanLink, LINK_PREFIX, MAX_LINK_PAYLOAD, MAX_QR_PAYLOAD, planLink, tidyPlan } from '../../src/core/files/link';
import { packCompact } from '../../src/core/files/compact';
import { createProject, createTeam, uid } from '../../src/core/model/factory';
import { ProjectSchema, type Element, type LngLat, type Project } from '../../src/core/model/schema';
import { buildMahlwinkelProject, MAHLWINKEL_EVENTS } from '../../src/core/templates/mahlwinkel';

const BASE = 'https://example.test/';
const decode = (url: string) => decodePlanLink(url.slice(BASE.length));
const encode = (value: unknown) => `${LINK_PREFIX}${Buffer.from(deflateSync(new TextEncoder().encode(JSON.stringify(value)), { level: 9 })).toString('base64url')}`;

let seed = 7;
const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
};
const somewhere = (): LngLat => [11.8 + random() * 0.03, 52.37 + random() * 0.02];

/** Typical squad additions: markers, routes, zones. */
function add(project: Project, n: number): Project {
    const layerId = project.layers[project.layers.length - 1].id;
    const elements = Array.from({ length: n }, (_, i): Element => {
        const base = { id: uid('el'), layerId, label: `Punkt ${i}` };
        return i % 5 < 3
            ? { ...base, kind: 'marker', type: 'poi', pos: somewhere() }
            : i % 5 === 3
                ? { ...base, kind: 'route', style: 'planned', arrow: true, points: Array.from({ length: 6 }, somewhere) }
                : { ...base, kind: 'zone', category: 'danger', fillOpacity: 0.18, shape: { type: 'circle', center: somewhere(), radiusM: 42.5 } };
    });
    return { ...project, elements: [...project.elements, ...elements] };
}

function full(): Project {
    const project = add(createProject({ name: 'Squad Älpha', areaId: 'mahlwinkel', center: [11.81234567, 52.38], zoom: 15.23456 }), 6);
    const team = { ...createTeam(0), formationId: uid('f') };
    const phase = { id: uid('ph'), name: 'Anmarsch', start: '10:00', camera: { center: somewhere(), zoom: 14, bearing: 12 } };
    project.teams = [team];
    project.phases = [phase];
    project.elements[0] = { ...project.elements[0], teamId: team.id, phaseIds: [phase.id], attachments: [] };
    project.drawings = [{ id: uid(), points: [somewhere(), somewhere()], color: '#112233', width: 3, opacity: 1, layerId: project.layers[0].id }];
    project.log = [{ id: uid(), t: '2026-12-23T10:00:00Z', text: 'Kontakt', teamId: team.id, elementId: project.elements[0].id }];
    return project;
}

/** Same objects in the same places, whatever their ids are called. */
function shape(project: Project) {
    const { createdAt: _c, updatedAt: _u, ...rest } = tidyPlan(project);
    return rest;
}

describe('plan links', () => {
    it('keep every reference, the plan id and places to about a metre', async () => {
        const project = full();
        const back = await decode(planLink(project, BASE, 'copy')!.url);
        expect(ProjectSchema.safeParse(back).success).toBe(true);
        expect(back.id).toBe(project.id);
        expect(back.elements[0].teamId).toBe(back.teams[0].id);
        expect(back.elements[0].phaseIds).toEqual([back.phases[0].id]);
        expect(back.log[0]).toMatchObject({ teamId: back.teams[0].id, elementId: back.elements[0].id });
        expect(back.drawings[0].layerId).toBe(back.layers[0].id);
        const [a, b] = [project.elements[1], back.elements[1]] as { pos: LngLat }[];
        expect(Math.abs(a.pos[0] - b.pos[0])).toBeLessThanOrEqual(0.5000001e-5);
        expect(Math.abs(a.pos[1] - b.pos[1])).toBeLessThanOrEqual(0.5000001e-5);
    });

    it('do not change the plan they are made from', () => {
        const project = full();
        const before = structuredClone(project);
        planLink(project, BASE, 'qr');
        expect(project).toEqual(before);
    });

    it('carry every event template in the form all versions read, and as a QR code', async () => {
        for (const event of MAHLWINKEL_EVENTS) {
            const project = buildMahlwinkelProject(event.id);
            const copy = planLink(project, BASE, 'copy');
            expect(copy?.needsUpdate, event.id).toBe(false);
            expect(copy!.url.length - BASE.length - LINK_PREFIX.length).toBeLessThanOrEqual(MAX_LINK_PAYLOAD);
            const qr = planLink(project, BASE, 'qr');
            expect(qr!.url.length - BASE.length - LINK_PREFIX.length).toBeLessThanOrEqual(MAX_QR_PAYLOAD);
            expect(shape(await decode(qr!.url)), event.id).toEqual(shape(project));
        }
    });

    it('refer to the template and carry changed, removed, added and reordered objects', async () => {
        const project = add(buildMahlwinkelProject('de', 'Angriff Nord'), 12);
        project.elements[5] = { ...project.elements[5], label: 'Umbenannt' };
        project.elements[6] = { ...project.elements[6], color: undefined, locked: false };
        project.elements.splice(8, 3);
        project.elements.unshift(project.elements.pop()!);
        project.layers[1] = { ...project.layers[1], visible: false };
        project.settings = { ...project.settings, grid: '100m' };
        delete project.view;
        const link = planLink(project, BASE, 'qr');
        expect(link?.needsUpdate).toBe(true);
        const back = await decode(link!.url);
        expect(shape(back)).toEqual(shape(project));
        expect(back.id).toBe(project.id);
        expect(back.updatedAt).toBe(project.updatedAt);
    });

    it('work compactly without a template too', async () => {
        const project = full();
        project.settings = { ...project.settings, unitScale: 1.5 };
        expect(shape(await decodePlanLink(encode(packCompact(tidyPlan(project)))))).toEqual(shape(project));
    });

    it('say when a plan is too large', () => {
        expect(planLink(add(createProject({ name: 'x', areaId: null }), 2000), BASE, 'copy')).toBeNull();
    });

    it('are refused with a reason when newer, on other event data, or broken', async () => {
        const compact = packCompact(tidyPlan(buildMahlwinkelProject('de')));
        // Versions before the compact form read `formatVersion` only and must ask for an update.
        expect(compact.formatVersion).toBeGreaterThan(1000);
        await expect(decodePlanLink(encode({ ...compact, compact: 2 }))).rejects.toThrow('project-newer');
        await expect(decodePlanLink(encode({ ...compact, v: 2 }))).rejects.toThrow('project-newer');
        await expect(decodePlanLink(encode({ ...compact, h: 'other' }))).rejects.toThrow('link-template');
        await expect(decodePlanLink(encode({ ...compact, t: 'unknown' }))).rejects.toThrow('link-template');
        await expect(decodePlanLink(encode({ ...compact, elements: [[0, 100000]] }))).rejects.toThrow('link-invalid');
        await expect(decodePlanLink(encode({ ...compact, elements: [[0, 9], 'x'] }))).rejects.toThrow('link-invalid');
        await expect(decodePlanLink(encode({ ...compact, elements: Array.from({ length: 30000 }, () => [0, 1]) }))).rejects.toThrow('link-invalid');
        await expect(decodePlanLink(encode({ ...compact, name: 5 }))).rejects.toThrow('project-invalid');
        await expect(decodePlanLink(encode({ ...compact, elements: [{ kind: 'marker', pos: ['a', 1] }] }))).rejects.toThrow('link-invalid');
        await expect(decodePlanLink(`${LINK_PREFIX}abc`)).rejects.toThrow('link-invalid');
        await expect(decodePlanLink(`${LINK_PREFIX}%%%`)).rejects.toThrow('link-invalid');
    });
});
