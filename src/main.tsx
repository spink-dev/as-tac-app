import './core/zodSetup';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'maplibre-gl/dist/maplibre-gl.css';
import './ui/styles/tokens.css';
import './ui/styles/base.css';
import './ui/styles/components.css';
import './ui/styles/app.css';
import './ui/styles/features/field.css';
import './ui/styles/features/geo.css';
import './ui/styles/features/library.css';
import './ui/styles/features/live.css';
import './ui/styles/features/loading.css';
import './ui/styles/features/phases.css';
import './ui/styles/features/relay.css';
import './ui/styles/features/terrain.css';
import './ui/styles/features/workspace.css';
import { App } from './App';

const root = document.getElementById('root');
if (!root) {
    throw new Error('root element missing');
}
createRoot(root).render(
    <StrictMode>
        <App />
    </StrictMode>,
);
