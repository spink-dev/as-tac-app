import { t } from '../../i18n';
import { terrainErrorText } from '../terrain/terrainText';

/** User-facing reason for a relay error code (never a raw exception text). */
export function relayErrorText(error: unknown): string {
    const code = error instanceof Error ? error.message : String(error);
    if (code.startsWith('terrain-')) {
        return terrainErrorText(error);
    }
    switch (code) {
        case 'relay-signature':
            return t('relay.errSignature');
        case 'relay-newer':
        case 'project-newer':
            return t('relay.errNewer');
        case 'relay-too-large':
            return t('relay.errTooLarge');
        case 'relay-changed':
        case 'relay-apply':
            return t('relay.errChanged');
        case 'relay-merge':
            return t('relay.errMerge');
        case 'relay-other-key':
            return t('relay.errSignature');
        case 'relay-no-plan':
            return t('relay.rosterNoPlan');
        case 'relay-old-roster':
            return t('relay.rosterOld');
        case 'relay-open-first':
            return t('relay.openFirst');
        case 'relay-format':
        case 'project-invalid':
            return t('relay.errFormat');
        default:
            return t('relay.errStorage');
    }
}
