import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import TvCastStage from './components/TvCastStage.jsx';
import './styles.css';

const pathname = window.location.pathname.replace(/\/+$/, '').toLowerCase();
const searchMode = new URLSearchParams(window.location.search).get('mode')?.toLowerCase();
const isTvMode = pathname === '/tv' || pathname === '/party' || searchMode === 'tv' || searchMode === 'party';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {isTvMode ? <TvCastStage /> : <App />}
  </React.StrictMode>
);
