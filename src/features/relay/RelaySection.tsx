import { QrCode, ScanLine } from 'lucide-react';
import { showDialog } from '../../core/store/dialogs';
import { useT } from '../../i18n';
import { Button } from '../../ui/components';

/** Entry in the share panel: pass the plan on, or receive one, without any network. */
export function RelaySection() {
    const t = useT();
    return (
        <section className="section">
            <div className="section__title">{t('relay.title')}</div>
            <p className="field__hint">{t('relay.hint')}</p>
            <div className="row-gap">
                <Button variant="primary" onClick={() => showDialog('share')} data-testid="relay-send"><QrCode size={18} /> {t('relay.send')}</Button>
                <Button onClick={() => showDialog('qrReceive')} data-testid="relay-receive"><ScanLine size={18} /> {t('relay.receive')}</Button>
            </div>
        </section>
    );
}
