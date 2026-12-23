import { useEffect } from 'react';
import { installRelayGuard } from '../../core/relay/guard';
import { useDialogs } from '../../core/store/dialogs';
import { onDemand } from '../../ui/onDemand';

const Send = onDemand(() => import('./SendDialog').then((module) => module.SendDialog));
const Receive = onDemand(() => import('./ReceiveDialog').then((module) => module.ReceiveDialog));

/**
 * «Weitergeben» (`showDialog('share')`) and «Empfangen» (`showDialog('qrReceive')`). Loaded when
 * opened, unmounted when closed (the camera must stop); the scanner itself loads when the camera starts.
 */
export function RelayDialogs() {
    const open = useDialogs((state) => state.open);
    const hide = useDialogs((state) => state.hide);
    useEffect(() => installRelayGuard(), []);
    return (
        <>
            {open === 'share' ? <Send.Part open onFail={hide} /> : null}
            {open === 'qrReceive' ? <Receive.Part open onFail={hide} /> : null}
        </>
    );
}
