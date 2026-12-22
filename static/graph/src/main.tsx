import { createRoot } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import './app.css';
import './ui.css';
import './blast.css';
import { Shell } from './Shell';

createRoot(document.getElementById('root')!).render(<Shell />);
