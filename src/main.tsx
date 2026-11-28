import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './app/App.tsx';
import 'leaflet/dist/leaflet.css';
import './styles/index.css';

// Optional web fonts load after the application bundle starts. Keeping this stylesheet
// out of index.html prevents a blocked font CDN from delaying the React entry point.
const optionalFonts = document.createElement('link');
optionalFonts.rel = 'stylesheet';
optionalFonts.href = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap';
document.head.append(optionalFonts);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
