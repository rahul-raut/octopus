import React from 'react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import OctopusDashboard from './OctopusDashboard.jsx';
import DoomedDashboard from './DoomedDashboard.jsx';

const App = window.location.pathname === '/doomed'
  ? DoomedDashboard
  : OctopusDashboard;

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>
);
